// Usage: node scripts/package-desktop.mjs <fresh portable ZIP> [output directory]
import {packager} from '@electron/packager';
import {readFile, writeFile, mkdir, copyFile, rm, rename, mkdtemp, lstat, cp} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import {fileURLToPath} from 'node:url';

const root = fileURLToPath(new URL('../',import.meta.url));
const metadata = JSON.parse(await readFile(path.join(root,'package.json')));
const version = metadata.version, electronVersion = metadata.devDependencies.electron;
const name = 'BiliSongBox';
const zip = path.resolve(process.argv[2]||'');
const output = path.resolve(process.argv[3] || 'dist');
const target = /(macos|windows)-(x64|arm64)\.zip$/.exec(path.basename(zip));
if (!target || path.basename(zip)!==name+'-v'+version+'-'+target[0])
  throw new Error('需要同版本的便携版 ZIP');
const [,system,arch] = target;
const darwin = system==='macos';
const platform = darwin?'darwin':'win32';
if (darwin && process.platform!=='darwin') throw new Error('macOS 应用需在 Mac 上打包和签名');
const mkdirp = dir => mkdir(dir,{recursive:true});
const run = (exe, ...args) => execFileSync(exe,args,{stdio:'inherit'});
const python = process.platform==='win32'?'python':'python3';
const work = await mkdtemp(path.join(os.tmpdir(),'songbox-build-'));
const artifact = name+'-v'+version+'-desktop-'+target[0];
const app = path.join(work,'app'), service=path.join(work,'songbox');
const electronZipDir = process.env.BILISONGBOX_ELECTRON_ZIPS;
try {
  if (electronZipDir) {
    const filename = 'electron-v'+electronVersion+'-'+platform+'-'+arch+'.zip';
    const digest = createHash('sha256').update(await readFile(path.join(electronZipDir,filename))).digest('hex');
    const hashes = JSON.parse(await readFile(path.join(root,'node_modules/electron/checksums.json')));
    if (hashes[filename]!==digest) throw new Error('Electron ZIP checksum mismatch');
  }
  await mkdirp(path.join(app,'desktop'));
  await mkdirp(output);
  if (darwin) run('ditto','-x','-k',zip,work);
  else run(python,'-m','zipfile','-e',zip,work);
  await rename(path.join(work,name),service);
  const manifest = JSON.parse(await readFile(path.join(service,'package.json')));
  if (manifest.name!==metadata.name || manifest.version!==version) throw new Error('便携版不匹配');
  for (const file of ['data','.env','services','node_modules/electron']) {
    if (await lstat(path.join(service,file)).catch(()=>null)) throw new Error('非干净的应用资源');
  }
  for (const file of ['src/music/artwork.js','src/music/library.js','src/core/gifts.js','web/studio.js',
    'web/console.js','web/guide.js','web/guide.css','web/room-id.js','web/artwork.js','web/overlay.js','browser-extension/room.js','runtime/'+(darwin?'node':'node.exe')]) {
    if (!(await lstat(path.join(service,file))).isFile()) throw new Error('缺失 '+file);
  }
  // Only ship the isolated desktop bootstrap, never the project checkout or developer files.
  for (const file of ['main.cjs','windows.cjs','runtime.cjs','bridge.cjs','sites.cjs','smoke.cjs',
    'console-preload.cjs','room-preload.cjs','icon.png'])
    await copyFile(path.join(root,'desktop',file),path.join(app,'desktop',file));
  await writeFile(path.join(app,'package.json'),JSON.stringify({
    name:'bili-songbox',productName:name,version,main:'desktop/main.cjs',
  }));
  const [folder] = await packager({
    name,dir:app,platform,arch,executableName:name,appVersion:version,
    appBundleId:'com.iryuko.bilisongbox',appCategoryType:'public.app-category.music',
    electronVersion,electronZipDir,icon:path.join(root,'desktop','icon.'+(darwin?'icns':'ico')),
    out:path.join(work,'out'),tmpdir:work,extraResource:[service],prune:false,asar:false,
    win32metadata:{ProductName:name,FileDescription:'BiliSongBox',CompanyName:'BiliSongBox'},
  });
  const dest = path.join(work,artifact);
  if (darwin) {
    const bundle = path.join(folder,name+'.app');
    run('codesign','--force','--deep','--sign','-','--timestamp=none',bundle);
    run('codesign','--verify','--deep','--strict',bundle);
    run('ditto','-c','-k','--keepParent','--sequesterRsrc',bundle,dest);
  } else {
    const dir = path.join(work,name);
    await rename(folder,dir);
    await copyFile(path.join(dir,'resources/songbox/README.md'),path.join(dir,'README.md'));
    run(python,'-c','import shutil,sys;shutil.make_archive(sys.argv[1][:-4],"zip",sys.argv[2],"BiliSongBox")',dest,work);
  }
  await cp(dest,path.join(output,artifact));
  console.log(path.join(output,artifact));
} finally {
  await rm(work,{recursive:true,force:true,maxRetries:4});
}
