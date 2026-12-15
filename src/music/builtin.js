import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { matchTracks, normalize } from '../core/commands.js';
import { createDesktopProviders } from './desktop.js';
import { catalogSource, musicError, neteaseWebGet, songUrl } from './desktop-catalog.js';

const audioType = /^audio\/(mpeg|mp3|aac|mp4|ogg|flac|wav|x-wav|webm)(?:;|$)/i;
const missing = () => musicError('UNPLAYABLE','网易云未提供这首歌的公开音频，未找到同一歌手的本地文件',422);

function audioURL(value,base) {
  let url;
  try { url=new URL(value,base); } catch { throw missing(); }
  if (!['http:','https:'].includes(url.protocol) || url.port || url.username || url.password ||
      !/^[a-z0-9-]+\.music\.126\.net$/i.test(url.hostname)) throw missing();
  url.protocol='https:';
  return url;
}

async function webStream(track,options,signal) {
  const {neteaseBrowser,fetchImpl=fetch}=options;
  const browser=!!neteaseBrowser?.peer;
  const entry=browser ? await neteaseBrowser.lookup(track.id,signal)
    : (await neteaseWebGet('song/enhance/player/url',{ids:JSON.stringify([Number(track.id)]),br:320000},fetchImpl,signal)).data?.[0];
  const source=browser?'浏览器':'网易云网页访客';
  const reject=message=>musicError('UNPLAYABLE',source+message+'，未找到同一歌手的本地文件',422);
  if (!entry || String(entry.id)!==String(track.id)) throw reject('返回的歌曲 ID 不一致');
  if (entry.freeTrialInfo) throw reject('仅获得试听片段');
  if (entry.code!==200 || !entry.url) {
    const code=Number.isInteger(entry.code)?'（返回码 '+entry.code+'）':'';
    const tip=browser?'，请检查网页登录和该账号的播放权限':'，可登录网易云网页后连接浏览器再测';
    throw reject((entry.fee===1?'未取得会员曲目音频':'未取得完整音频')+code+tip);
  }
  if (track.durationMs && Number(entry.time)>0 && Number(entry.time)+4500<track.durationMs) throw reject('返回的音频时长不足');
  return {url:audioURL(entry.url),source,durationMs:track.durationMs ||
    (Number.isSafeInteger(entry.time) && entry.time>0 ? entry.time : undefined)};
}

// Only the numeric ID enters the public player URL. Never forward account
// credentials, arbitrary catalog URLs, redirects to song pages, or cookies.
async function audioResponse(url,range,fetchImpl,signal) {
  for (let hop=0;hop<4;hop++) {
    const response=await fetchImpl(url,{redirect:'manual',credentials:'omit',signal,
      headers:{'accept-encoding':'identity',...(range ? {range} : {})}});
    if ([200,206].includes(response.status) && audioType.test(response.headers.get('content-type') || ''))
      return {response,url};
    await response.body?.cancel();
    const location=response.headers.get('location');
    if (![301,302,303,307,308].includes(response.status) || !location) throw missing();
    url=audioURL(location,url);
  }
  throw missing();
}

async function resolveStream(track,options,signal) {
  songUrl('netease',track.id);
  const media=catalogSource('netease',options.env)==='netease-web' ? await webStream(track,options,signal)
    : {url:new URL('https://music.163.com/song/media/outer/url?id='+track.id+'.mp3'),source:'网易云音乐',durationMs:track.durationMs};
  const result=await audioResponse(media.url,'bytes=0-3',options.fetchImpl || fetch,signal);
  await result.response.body?.cancel();
  return {stream:result.url,durationMs:media.durationMs,source:media.source};
}

export async function sendAudio(req,res,local,fetchImpl=fetch) {
  const stream=local.stream;
  if (!stream || !local.live() || local.job?.action!=='play' ||
      stream.attemptId!==req.params.attemptId || local.job.attemptId!==stream.attemptId)
    return res.sendStatus(404);
  const range=req.headers.range;
  if (range && !/^bytes=(?:\d{1,15}-\d{0,15}|-\d{1,15})$/.test(range)) return res.sendStatus(416);
  const cancel=new AbortController();
  res.once('close',()=>cancel.abort());
  const signal=AbortSignal.any([cancel.signal,stream.signal]);
  const timer=setTimeout(()=>cancel.abort(),10000);
  try {
    const {response}=await audioResponse(stream.url,range,fetchImpl,signal);
    clearTimeout(timer);
    if (local.stream!==stream || !local.live() || local.job?.action!=='play') {
      await response.body?.cancel();
      return res.sendStatus(410);
    }
    res.status(response.status);
    for (const key of ['content-type','content-length','content-range','accept-ranges']) {
      const value=response.headers.get(key);
      if (value) res.set(key,value);
    }
    if (req.method==='HEAD') { await response.body?.cancel(); return res.end(); }
    await pipeline(Readable.fromWeb(response.body),res,{signal});
  } catch {
    if (!res.headersSent && !res.destroyed) res.status(502).end();
    else if (!res.destroyed) res.destroy();
  } finally { clearTimeout(timer); }
}

function sameRecording(track,other) {
  return normalize(track.title)===normalize(other.title) && normalize(track.artist)===normalize(other.artist);
}

export function builtinProviders(options,local) {
  const catalogs=createDesktopProviders({...options,builtin:true});
  const [netease]=catalogs;
  return catalogs.map(catalog=>{
    const {id,label,listTracks,search,searchUrl,addTrack,testConnection,configureCredentials,startLogin,close}=catalog;
    let resolving;
    async function locate(track,signal) {
      const timeout=AbortSignal.any([signal,AbortSignal.timeout(7000)]);
      let source=track, stream, failure;
      try {
        // The QQ search key yields detail pages only. Try the exact same
        // recording on NetEase if its catalog is configured.
        if (id==='qqmusic') {
          source=undefined;
          if (['netease-web','netease-cli'].includes(catalogSource('netease',options.env))) {
            const query=track.title+' '+track.artist;
            try {
              source=matchTracks(query,await netease.search(query,{signal:timeout})).find(t=>sameRecording(track,t));
            } catch { timeout.throwIfAborted(); }
          }
          if (!source) throw musicError('UNPLAYABLE','QQ 音乐查询 Key 仅提供歌曲详情，未找到同一歌手的可播音频',422);
        }
        stream=await resolveStream(source,options,timeout);
      } catch(error) {
        signal.throwIfAborted();
        failure=error.code==='UNPLAYABLE' ? error :
          musicError('UNPLAYABLE','音频连接失败或超时，未找到同一歌手的本地文件',422);
      }
      signal.throwIfAborted();
      if (stream) return stream;
      const copy=local.listTracks().find(t=>sameRecording(track,t) && local.mediaPath(t.id));
      if (!copy) throw failure;
      return {fileId:copy.id,source:'本地同曲'};
    }

    return {
      id,label,listTracks,search,searchUrl,addTrack,configureCredentials,startLogin,close,
      autoSelect:true,builtin:true,searchInBackground:true,
      async probe(args) {
        const info=await catalog.probe(args);
        return {...info,manual:false,available:local.live(),detail:local.live()?'点歌台内置播放器已启用':'请先在点歌台点击「启用播放」'};
      },
      async testConnection(query,{signal=AbortSignal.timeout(10000)}={}) {
        const result=await testConnection(query,{signal});
        const {best}=result.catalog;
        if (best) {
          try {
            const match=await locate(best,signal);
            result.catalog.detail+=!match.stream?'。已找到同一歌手的本地文件':
              match.source==='网易云音乐'?'。网易云公开音频可访问':'。'+match.source+'音频可访问';
          } catch (error) {
            result.catalog.detail+='。'+(error.code==='UNPLAYABLE'?error.message:'音频检测超时，请稍后再试');
          }
          result.desktop.detail='';
        }
        return result;
      },
      async play(track,{attemptId,signal}) {
        const controller=new AbortController();
        resolving={attemptId,controller};
        try {
          const source=await locate(track,AbortSignal.any([signal,controller.signal]));
          if (!controller.signal.aborted) local.assign(track.id,attemptId,source);
        } catch(error) {
          if (!controller.signal.aborted) throw error;
        } finally {
          if (resolving?.attemptId===attemptId) resolving=null;
        }
      },
      snapshot:()=>local.snapshot(),
      stop(args) {
        if (resolving?.attemptId===args.attemptId) resolving.controller.abort();
        return local.stop(args);
      }
    };
  });
}
