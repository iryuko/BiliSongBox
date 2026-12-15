import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import {createDesktopProviders} from '../src/music/desktop.js';

const pwsh=process.env.BILISONGBOX_TEST_PWSH || (process.platform==='win32' && 'powershell.exe');
test('在 PowerShell 编译音频会话探测器，并验证只允许匹配指定客户端的进程名', {skip:!pwsh},async()=>{
  const script=fileURLToPath(new URL('../src/music/native/windows-output.ps1',import.meta.url));
  const {stdout}=await promisify(execFile)(pwsh,['-NoProfile','-NonInteractive','-Command',
    ". '"+script.replaceAll("'","''")+"'; @('cloudmusic','cloudmusic.exe','othercloudmusic','QQMusic','msedge','cloudmusic_helper') | ForEach-Object {[SongBoxAudio]::Matches('netease',$_)}"]);
  assert.deepEqual(stdout.trim().split(/\s+/),['True','False','False','False','False','True']);
});
test('诊断显示客户端实际设备、应用与设备静音和采样信号，不泄露其他进程，失败不等于静音',async t=>{
  let rows=[];
  const pair=createDesktopProviders({platform:'win32',env:{},runFile:async(file,args,opts)=>{
    assert.ok(file.endsWith('powershell.exe'));assert.equal(args.at(-1),'netease');assert.equal(opts.shell,false);
    return {stdout:JSON.stringify(rows)};
  }});
  t.after(()=>pair.forEach(p=>p.close()));
  const [p]=pair;
  assert.match((await p.output()).detail,/未找到/);
  rows=[{device:'耳机',active:true,appVolume:35,muted:false,deviceMuted:true,deviceVolume:30,peak:0.02,other:'private'}];
  const muted=await p.output();
  assert.match(muted.detail,/耳机.*设备.*静音/);
  assert.ok(!JSON.stringify(muted).includes('private'));
  rows[0].deviceMuted=false;
  assert.match((await p.output()).detail,/35%.*有音频信号/);
  rows[0].peak=0;
  assert.match((await p.output()).detail,/未检测到信号/);
  rows[0].muted=true;
  assert.match((await p.output()).detail,/应用.*静音/);
  rows=null;
  assert.match((await p.output()).detail,/无法读取/);
});
test('PowerShell 只选中唯一指定客户端的媒体会话，歧义时不控制播放器', {skip:!pwsh},async()=>{
  const script=fileURLToPath(new URL('../src/music/native/windows-player.ps1',import.meta.url));
  const {stdout}=await promisify(execFile)(pwsh,['-NoProfile','-NonInteractive','-Command',
    ". '"+script.replaceAll("'","''")+"'; $one=@{SourceAppUserModelId='C:\\App\\cloudmusic.exe'}; $other=@{SourceAppUserModelId='othercloudmusic.exe'}; " +
    "Write-Output (Select-PlayerSession @($one,$other) 'cloudmusic.exe').SourceAppUserModelId; Write-Output ($null -eq (Select-PlayerSession @($one,$one) 'cloudmusic.exe'))"]);
  assert.deepEqual(stdout.trim().split(/\s+/),['C:\\App\\cloudmusic.exe','True']);
});
