import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { problem } from './core/queue.js';

const windowsDialog = `
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Windows.Forms
$dialog = New-Object System.Windows.Forms.OpenFileDialog
$dialog.Title = 'BiliSongBox'
$dialog.Filter = 'Danmaku logs (*.log;*.txt;*.jsonl)|*.log;*.txt;*.jsonl|All files (*.*)|*.*'
if ($dialog.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::WriteLine($dialog.FileName) }
$dialog.Dispose()
`;
export async function pickLogFile() {
  const options = {timeout:120000, maxBuffer:8192, windowsHide:true};
  try {
    let result;
    if (process.platform === 'darwin') {
      result = await promisify(execFile)('/usr/bin/osascript',['-e',
        'try\nreturn POSIX path of (choose file with prompt "选择含有点歌弹幕的日志文件")\non error number -128\nreturn ""\nend try'],options);
    } else if (process.platform === 'win32') {
      const exe = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32','WindowsPowerShell','v1.0','powershell.exe');
      result = await promisify(execFile)(exe,['-NoProfile','-STA','-Command',windowsDialog],options);
    } else throw new Error();
    return result.stdout.trim();
  } catch {
    throw problem('未能打开系统文件选择器。可以直接粘贴日志文件的完整路径。', 409);
  }
}
