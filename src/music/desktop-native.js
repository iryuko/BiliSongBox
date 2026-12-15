import { spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { normalize } from '../core/commands.js';
import { musicError } from './desktop-catalog.js';

const script = fileURLToPath(new URL('./native/windows-player.ps1', import.meta.url));
const offline = () => musicError('PROVIDER_UNAVAILABLE', 'Windows 客户端连接不可用，请在原客户端核对播放');

// A single PowerShell worker is shared across polling and commands; stdin EOF also closes it on server exit.
function windowsWorker(env) {
  const executable = path.win32.join(env.SystemRoot || env.SYSTEMROOT || 'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
  let worker, serial = 0, idleTimer;
  const waiting = new Map();

  function close(reason = offline()) {
    clearTimeout(idleTimer);
    const child = worker;
    worker = undefined;
    if (child && !child.killed) child.kill();
    for (const task of waiting.values()) task.reject(reason);
    waiting.clear();
  }
  function start() {
    if (worker) return worker;
    const child = spawn(executable, ['-NoLogo','-NoProfile','-NonInteractive','-File',script],
      {stdio:['pipe','pipe','pipe'], windowsHide:true, shell:false});
    worker = child;
    const failure = () => { if (worker === child) close(); };
    child.on('error', failure);
    child.on('exit', failure);
    child.stdin.on('error', failure);
    child.stdout.on('error', failure);
    child.stderr.resume();
    createInterface({input:child.stdout}).on('line', line => {
      if (worker !== child) return;
      let reply;
      try { reply = JSON.parse(line.replace(/^\uFEFF/u,'')); } catch { return failure(); }
      const task = waiting.get(reply.serial);
      if (!task) return;
      waiting.delete(reply.serial);
      if (reply.ok === true) task.resolve(reply.result);
      else task.reject(offline());
      if (!waiting.size) idleTimer = setTimeout(close, 30000).unref();
    });
    return child;
  }

  async function call(action, args, signal) {
    signal?.throwIfAborted();
    clearTimeout(idleTimer);
    const child = start();
    const seq = ++serial;
    const timeout = AbortSignal.timeout(action === 'qqPlay' ? 7000 : 2600);
    const cancel = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const onAbort = () => { if (waiting.has(seq)) close(cancel.reason); };
    cancel.addEventListener('abort', onAbort, {once:true});
    try {
      return await new Promise((resolve, reject) => {
        waiting.set(seq, {resolve, reject});
        child.stdin.write(JSON.stringify({serial:seq, action, args}) + '\n', 'utf8', err => {
          if (err && worker === child) close();
        });
      });
    } finally { cancel.removeEventListener('abort', onAbort); }
  }
  return {call, close};
}

function sameArtists(a, b) {
  const parts = s => normalize(s).split(/\s*[,，、/&;；]\s*/u).filter(Boolean).sort().join('/');
  return !!a && !!b && parts(a) === parts(b);
}

export function compatibleMedia(track, media) {
  if (!media || normalize(track.title) !== normalize(media.title) || !sameArtists(track.artist, media.artist)) return false;
  if (media.nativeTrackId && media.nativeTrackId !== track.id) return false;
  if (track.version && !normalize(media.title + ' ' + media.album).includes(normalize(track.version))) return false;
  const hasLengths = track.durationMs > 0 && media.durationMs > 0;
  if (track.album && normalize(track.album) !== normalize(media.album) &&
      (normalize(media.album) || !hasLengths)) return false;
  if (hasLengths && Math.abs(track.durationMs - media.durationMs) > 2500) return false;
  return true;
}

export function mediaIdentity(track, media) {
  if (!compatibleMedia(track, media)) return null;
  if (media.nativeTrackId === track.id) return 'client_track_id';
  return track.album || (track.durationMs > 0 && media.durationMs > 0) ? 'matched_metadata' : null;
}

async function detectMacApp(id, runFile, signal) {
  const netease = id === 'netease';
  const bundle = netease ? 'com.netease.163music' : 'com.tencent.QQMusicMac';
  const usual = netease ? '/Applications/NeteaseMusic.app' : '/Applications/QQMusic.app';
  const read = (file, args) => runFile(file, args, {signal, timeout:1200, maxBuffer:65536});
  async function inspect(app) {
    const plist = path.join(app, 'Contents', 'Info.plist');
    const extract = async (key, format) => (await read('/usr/bin/plutil', ['-extract',key,format,'-o','-',plist])).stdout.trim();
    try {
      if (await extract('CFBundleIdentifier', 'raw') !== bundle) return null;
    } catch { signal?.throwIfAborted(); return null; }
    let dispatch = false;
    if (netease) {
      try {
        const types = JSON.parse(await extract('CFBundleURLTypes', 'json'));
        dispatch = types.some(type => type.CFBundleURLSchemes?.includes('orpheus'));
      } catch { signal?.throwIfAborted(); }
    }
    return {detected:true, dispatch};
  }
  const installed = await inspect(usual);
  if (installed) return installed;
  const {stdout} = await read('/usr/bin/mdfind', ['kMDItemCFBundleIdentifier == "' + bundle + '"']);
  for (const app of stdout.split(/\r?\n/u)) {
    if (app === usual || !path.isAbsolute(app) || !app.endsWith('.app')) continue;
    const found = await inspect(app);
    if (found) return found;
  }
  return {detected:false, dispatch:false};
}

// The media helper may be unavailable on a Windows installation. Look up the
// registered handler independently, without running the registry command line.
async function windowsNeteaseHandler(env, runFile, statFile, signal) {
  try {
    const reg = path.win32.join(env.SystemRoot || env.SYSTEMROOT || 'C:\\Windows','System32','reg.exe');
    const {stdout} = await runFile(reg, ['query','HKCR\\orpheus\\shell\\open\\command','/ve'],
      {signal, windowsHide:true, shell:false, timeout:1000, maxBuffer:16384});
    const lines = stdout.trim().split(/\r?\n/u).filter(line=>line.trim());
    if (lines.length !== 2 || !/^HKEY_CLASSES_ROOT\\orpheus\\shell\\open\\command$/iu.test(lines[0].trim())) return;
    const value = /^\s*\([^)]*\)\s+REG_SZ\s+(.+)$/iu.exec(lines[1])?.[1];
    const match = /^(?:"([^"]+)"|([^\s"]+))\s+(?:(--?webcmd=)|(--?webcmd)\s+)?(?:"%[1l]"|%[1l])\s*$/iu.exec(value || '');
    if (!match) return;
    const exe = match[1] || match[2];
    if (!/^[a-z]:\\(?:[^<>:"/\\|?*%\u0000-\u001f\ufffd]+\\)*cloudmusic\.exe$/iu.test(exe) ||
        path.win32.normalize(exe) !== exe || !(await statFile(exe)).isFile()) return;
    return {exe, option:match[3] || match[4] || ''};
  } catch { signal?.throwIfAborted(); }
}

export function createNativeController({platform, env, runFile, windowsCall, statFile=stat, spawnClient=spawn}) {
  const worker = windowsWorker(env);
  const outputChecks = new Map();
  async function readOutput(id) {
    const label = id === 'netease' ? '网易云音乐' : 'QQ 音乐';
    if (platform !== 'win32') return {detail:label+' 由客户端输出。请在系统声音设置检查输出设备和客户端音量。'};
    const file = path.win32.join(env.SystemRoot || env.SYSTEMROOT || 'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
    try {
      const helper = fileURLToPath(new URL('./native/windows-output.ps1',import.meta.url));
      const {stdout} = await runFile(file,['-NoLogo','-NoProfile','-NonInteractive','-File',helper,id],
        {timeout:10000,windowsHide:true,shell:false,maxBuffer:65536});
      const rows = JSON.parse(stdout.trim());
      if (!Array.isArray(rows)) throw offline();
      if (!rows.length) return {detail:'未找到 '+label+' 的音频会话。请核对客户端是否已开始播放目标歌曲。'};
      const lines = rows.sort((a,b)=>Number(b.active)-Number(a.active)).slice(0,6).map(row=>{
        const app = row.muted || row.appVolume===0 ? '应用已静音' : '应用音量 '+row.appVolume+'%';
        const device = row.deviceMuted || row.deviceVolume===0 ? '设备已静音' : '设备音量 '+row.deviceVolume+'%';
        const signal = !row.active ? '会话未活动' : row.peak == null ? '无法读取电平' :
          row.peak > 0 ? '有音频信号' : '本次采样未检测到信号';
        return [String(row.device).slice(0,150),app,device,signal].join(' · ');
      });
      return {detail:label+' → '+lines.join(' / ')+'。请核对直播软件是否采集了这个应用或输出设备。'};
    } catch {
      return {detail:'无法读取 Windows 音频会话。请在「系统 → 声音 → 音量混合器」检查 '+label+' 的设备和音量。'};
    }
  }
  const call = windowsCall || worker.call;
  const windows = platform === 'win32';
  const unavailable = new Set();
  const canObserve = () => windows && env.BILISONGBOX_WINDOWS_MEDIA === '1';
  const appId = id => id === 'netease' ? env.BILISONGBOX_NETEASE_AUMID || 'cloudmusic.exe'
    : env.BILISONGBOX_QQ_AUMID || 'QQMusic.exe';
  function canDispatch(id) {
    return id === 'netease' ? ['darwin','win32'].includes(platform) && env.BILISONGBOX_NETEASE_HANDOFF === '1'
      : windows && env.BILISONGBOX_QQ_UIA === '1';
  }
  return {
    canDispatch, canObserve,
    output(id) {
      if (!outputChecks.has(id)) outputChecks.set(id,readOutput(id).finally(()=>outputChecks.delete(id)));
      return outputChecks.get(id);
    },
    async probe(id, signal) {
      let dispatch = false, observation = false, clientDetected = null;
      const dispatchEnabled = canDispatch(id), observationEnabled = canObserve();
      try {
        if (windows) {
          const result = await call('capabilities', {provider:id, appId:appId(id),
            checkDispatch:dispatchEnabled, checkObservation:observationEnabled}, signal);
          clientDetected = typeof result?.detected === 'boolean' ? result.detected : null;
          dispatch = dispatchEnabled && result?.dispatch === true;
          observation = observationEnabled && result?.observation === true;
          if (dispatch || observation) clientDetected = true;
        } else if (platform === 'darwin') {
          const result = await detectMacApp(id, runFile, signal);
          clientDetected = result.detected;
          dispatch = dispatchEnabled && result.dispatch;
        }
        unavailable.delete(id);
      } catch {
        signal?.throwIfAborted();
        if (windows) {
          unavailable.add(id);
          if (id === 'netease' && dispatchEnabled && await windowsNeteaseHandler(env,runFile,statFile,signal))
            clientDetected = dispatch = true;
        }
      }
      const target = !dispatchEnabled ? '轮到后由主播在原客户端点播'
        : !dispatch ? '尚未检测到客户端点播入口，可手动打开歌曲'
        : id === 'netease' ? '已检测到网易云客户端的点播协议' : '已找到 QQ 音乐的搜索控件，轮到时会核对目标行和播放按钮';
      const feedback = observation ? '已发现目标 Windows 媒体会话，播放时再核对曲目信息与进度'
        : !dispatchEnabled ? '由主播核对实播、停声与结束'
        : (unavailable.has(id) ? 'Windows 媒体助手暂不可用。' : observationEnabled ? '尚未发现目标媒体会话。' : '') +
          '点播成功后若缺少实时进度，将按已知时长估算接歌时间';
      return {clientDetected, dispatchEnabled, observationEnabled, nativeDispatch:dispatch, nativeObservation:observation,
        dispatchSupported:windows || (platform === 'darwin' && id === 'netease'), observationSupported:windows,
        detail:target + '。' + feedback};
    },
    async dispatch(id, track, signal) {
      // Select a single transport before dispatch. A lost acknowledgement
      // after handing over a song must never trigger a second launch.
      if (windows && !(id === 'netease' && unavailable.has(id))) {
        const result = await call(id === 'netease' ? 'neteasePlay' : 'qqPlay',
          {id:track.id, title:track.title,artist:track.artist,album:track.album || '', version:track.version || ''}, signal);
        if (!result?.accepted) throw offline();
        return;
      }
      const payload = {type:'song', id:Number(track.id), cmd:'play', channel:'webset'};
      const url = 'orpheus://' + Buffer.from(JSON.stringify(payload), 'ascii').toString('base64');
      if (windows) {
        const handler = await windowsNeteaseHandler(env,runFile,statFile,signal);
        signal?.throwIfAborted();
        if (!handler) throw offline();
        const {exe,option} = handler;
        const args = option.endsWith('=') ? [option + url] : [option,url].filter(Boolean);
        await new Promise((resolve,reject)=>{
          const child = spawnClient(exe,args,{shell:false,stdio:'ignore',detached:true});
          child.once('error',reject);
          child.once('spawn',()=>{child.unref();resolve();});
        });
        return;
      }
      await runFile('/usr/bin/open', ['-b','com.netease.163music',url], {signal,timeout:6000,maxBuffer:65536});
    },
    async read(id, signal) {
      if (!canObserve() || unavailable.has(id)) return null;
      const source = appId(id);
      const value = await call('read', {appId:source, includeQqId:id === 'qqmusic' && env.BILISONGBOX_QQ_UIA === '1'}, signal);
      if (typeof value?.appId !== 'string') return null;
      const actual = normalize(value.appId);
      const byPath = ['cloudmusic.exe','qqmusic.exe'].includes(normalize(source)) &&
        /^[a-z]:\\/u.test(actual) && path.win32.basename(actual) === normalize(source);
      return actual === normalize(source) || byPath ? value : null;
    },
    async pause(id, track, signal, identity) {
      const res = await call('pause', {appId:appId(id),title:track.title,artist:track.artist,
        album:track.album || '', expectedMid:identity === 'client_track_id' ? track.id : ''}, signal);
      return res?.accepted === true;
    },
    close:worker.close
  };
}
