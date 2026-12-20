import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream, existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { problem } from '../core/queue.js';

// Import only user-selected bytes. Neither the name nor any tags become a path.
const containers = new Map([
  ['.wav', /^WAVE$/], ['.mp3', /^MPEG$/], ['.m4a', /^(?:M4A|isom|iso\d|mp4)/i],
  ['.ogg', /^Ogg$/], ['.flac', /^FLAC$/], ['.aac', /^ADTS/], ['.webm', /^EBML\/webm$/i],
]);
const clean = value => String(value || '').replace(/[\x00-\x1f\x7f]/gu,' ').trim().slice(0,160);
const maximum = 256 * 1024 * 1024;

function tagText(info, name, tag) {
  const value = info.common[name];
  // RIFF INFO has no charset marker. FFmpeg can store UTF-8 bytes while
  // the tag reader maps every byte directly to a Latin-1 character.
  if (info.format.container === 'WAVE' && typeof value === 'string' && /^[\x00-\xff]+$/u.test(value)
      && info.native.exif?.some(item => item.id === tag && item.value === value)) {
    try {
      const decoded = new TextDecoder('utf-8',{fatal:true}).decode(Buffer.from(value,'latin1'));
      return clean(decoded);
    } catch { /* A genuine Latin-1 tag keeps its original text. */ }
  }
  return clean(value);
}

async function identify(file, name, ext, id) {
  const {parseFile} = await import('music-metadata');
  const info = await parseFile(file,{skipCovers:true,maxMemoryAllocation:16*1024*1024,maxMetadataEntries:2048}).catch(()=>null);
  if (!info?.format.hasAudio || info.format.hasVideo || !containers.get(ext).test(info.format.container))
    throw problem('音频无效或格式与扩展名不符',400);
  const stem = name.slice(0,-ext.length);
  const split = stem.lastIndexOf(' - ');
  const title = tagText(info,'title','INAM') || clean(split < 0 ? stem : stem.slice(0,split));
  const artist = tagText(info,'artist','IART') || clean(split < 0 ? '' : stem.slice(split+3));
  if (!title) throw problem('没有可用的歌名',400);
  const seconds = info.format.duration;
  return {id,title,artist,imported:true,...(Number.isFinite(seconds) && seconds > 0 ?
    {durationMs:Math.round(seconds*1000)} : {})};
}

export function createLibrary({dataDir,local,engine}) {
  const dir = path.join(dataDir,'library');
  mkdirSync(dir,{recursive:true,mode:0o700});
  if (lstatSync(dir).isSymbolicLink()) throw problem('请使用实际的本地曲库目录');
  const base = realpathSync(dir);
  const db = engine.store.db;
  db.exec('CREATE TABLE IF NOT EXISTS imports(id TEXT PRIMARY KEY, ext TEXT NOT NULL, track TEXT NOT NULL)');
  const saved = db.prepare('SELECT id,ext,track FROM imports');
  const store = db.prepare('INSERT OR REPLACE INTO imports(id,ext,track) VALUES(?,?,?)');
  const forget = db.prepare('DELETE FROM imports WHERE id=?');
  // The profile's exclusive lock guarantees no other importer is writing here.
  for (const name of readdirSync(base)) {
    if (/^\.[0-9a-f-]{36}\.part$/.test(name)) rmSync(path.join(base,name),{force:true});
  }
  function restore() {
    for (const row of saved.all()) {
      if (!/^[0-9a-f]{64}$/.test(row.id) || !containers.has(row.ext)) continue;
      const file = path.join(base,row.id + row.ext);
      if (existsSync(file) && lstatSync(file).isFile())
        local.library.set(row.id,{base,file,track:JSON.parse(row.track)});
    }
  }
  restore();

  async function upload(req) {
    if (!req.is('application/octet-stream')) throw problem('请选择音频文件',400);
    let name;
    try {name = decodeURIComponent(req.get('X-Songbox-Name') || '');} catch {}
    if (!name || name.length > 255 || /[\\\/:\x00-\x1f\x7f]/u.test(name))
      throw problem('音频文件名无效',400);
    const ext = path.extname(name).toLowerCase();
    if (!containers.has(ext)) throw problem('不支持此音频格式',400);
    const size = Number(req.get('content-length'));
    if (!Number.isSafeInteger(size) || size <= 0) throw problem('音频文件为空或缺少长度',400);
    if (size > maximum) throw problem('单个文件最多 256 MB',413);
    const hash = createHash('sha256');
    const tmp = path.join(base,'.'+randomUUID()+'.part');
    try {
      await pipeline(req,new Transform({transform(chunk,_encoding,done) {
        hash.update(chunk);
        done(null,chunk);
      }}),createWriteStream(tmp,{flags:'wx',mode:0o600}));
      const id = hash.digest('hex');
      const track = await identify(tmp,name,ext,id);
      const file = path.join(base,id+ext);
      // No await between the duplicate check and the catalog update.
      const old = local.library.get(id);
      if (old && local.mediaPath(id)) return {duplicate:true,track:old.track};
      renameSync(tmp,file);
      try { store.run(id,ext,JSON.stringify(track)); }
      catch (error) { rmSync(file,{force:true}); throw error; }
      local.library.set(id,{base,file,track});
      return {duplicate:false,track};
    } finally {
      rmSync(tmp,{force:true});
    }
  }

  function remove(id) {
    const item = local.library.get(id);
    if (!item?.track.imported || item.base !== base) throw problem('找不到已导入的歌曲',404);
    if (local.artwork?.fileId === id || engine.rows().some(row=>row.provider==='local' && row.track?.id===id))
      throw problem('歌曲正在排队或播放，请先移出队列');
    rmSync(item.file,{force:true});
    forget.run(id);
    local.library.delete(id);
  }
  return {upload,remove,refresh() {local.rescan();restore();}};
}
