import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { selectionMatches, sameLabel } from '../core/commands.js';
import { lookupQQ, qqAudioURL } from './qq-play.js';
import { RandomSongs } from './random.js';
import { createDesktopProviders } from './desktop.js';
import { catalogSource, musicError, neteaseWebGet, songUrl } from './desktop-catalog.js';

const audioType = /^audio\/(mpeg|mp3|aac|mp4|ogg|flac|wav|x-wav|webm)(?:;|$)/i;
const missing = () => musicError('UNPLAYABLE','网易云未提供这首歌的公开音频',422);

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
  const reject=message=>musicError('UNPLAYABLE',source+message,422);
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

// Only use platform media hosts for each stream. Never forward account
// credentials, arbitrary catalog URLs, redirects to song pages, or cookies.
async function audioResponse(url,range,fetchImpl,signal,qq=false) {
  const redirect=qq ? qqAudioURL : audioURL;
  for (let hop=0;hop<4;hop++) {
    const response=await fetchImpl(url,{redirect:'manual',credentials:'omit',signal,
      headers:{'accept-encoding':'identity',...(range ? {range} : {})}});
    if ([200,206].includes(response.status) && audioType.test(response.headers.get('content-type') || ''))
      return {response,url};
    await response.body?.cancel();
    const location=response.headers.get('location');
    if (![301,302,303,307,308].includes(response.status) || !location) break;
    url=redirect(location,url);
  }
  if (qq) throw musicError('UNPLAYABLE','QQ 音乐音频暂时无法播放',422);
  throw missing();
}

async function resolveQQ(track,options,signal) {
  songUrl('qqmusic',track.id);
  const {qqLookup,fetchImpl=fetch}=options;
  const entry=qqLookup ? await qqLookup(track.id,signal) : await lookupQQ(track.id,fetchImpl,signal);
  signal.throwIfAborted();
  if (!entry?.url || entry.id!==track.id || !Number.isSafeInteger(entry.durationMs) ||
      entry.durationMs<=0 || (track.durationMs && entry.durationMs+4500<track.durationMs))
    throw musicError('UNPLAYABLE',qqLookup?'QQ 音乐未提供完整音频，请检查内置窗口登录及单曲权限':
      'QQ 音乐未提供访客可播的完整音频',422);
  const result=await audioResponse(qqAudioURL(entry.url),'bytes=0-3',fetchImpl,signal,true);
  await result.response.body?.cancel();
  return {stream:result.url,durationMs:Math.max(track.durationMs || 0,entry.durationMs),source:'QQ 音乐'};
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
    const {response}=await audioResponse(stream.url,range,fetchImpl,signal,stream.audioProvider==='qqmusic');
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

// NetEase joins separate singers with " / ". QQ may use "/" or a comma.
// Keep each full credit in order, including spaces inside a singer's name.
function sameCredits(a,b) {
  if (sameLabel(a,b)) return true;
  const split=value=>String(value || '').split(/\s*[/、，,]\s*/u);
  const left=split(a),right=split(b);
  return left.length>1 && left.length===right.length &&
    left.every((name,i)=>name && sameLabel(name,right[i]));
}

function sameRecording(track,other) {
  return sameLabel(track.title,other.title) && sameCredits(track.artist,other.artist) &&
    sameLabel(track.version,other.version);
}

async function counterpart(catalog,track,signal) {
  const query=track.title+' - '+track.artist;
  const results=await catalog.search(query,{signal});
  const candidates=results.map(t=>sameCredits(track.artist,t.artist) ? {...t,artist:track.artist} : t);
  return selectionMatches(query,candidates).find(t=>!t.needsChoice && !t.corrected && sameRecording(track,t));
}

export function builtinProviders(options,local) {
  const catalogs=createDesktopProviders({...options,builtin:true});
  const [netease,qq]=catalogs;
  return catalogs.map(catalog=>{
    const {id,label,listTracks,search,searchUrl,addTrack,testConnection,configureCredentials,startLogin,close}=catalog;
    let resolving;
    const hasQQAudio=()=>catalogSource('qqmusic',options.env)==='qq-api';
    async function locate(track,signal,checkQQ=false,skipNetease=false) {
      const tryQQ=!track.fromLibrary && checkQQ && id==='netease' && hasQQAudio();
      const tryNet=!track.fromLibrary && id==='qqmusic' && ['netease-web','netease-cli'].includes(catalogSource('netease',options.env));
      const deadline=AbortSignal.any([signal,AbortSignal.timeout(7500)]);
      // Leave the second service time to answer even if the first one stalls.
      const first=tryQQ || tryNet ? AbortSignal.any([deadline,AbortSignal.timeout(4000)]) : deadline;
      const issues=[];
      let qqUrl;
      async function attempt(provider,timeout,match) {
        let picked;
        try {
          timeout.throwIfAborted();
          picked=match ? await counterpart(provider,track,timeout) : track;
          timeout.throwIfAborted();
          if (!picked) {
            issues.push(provider===qq?'QQ 音乐未匹配到同一版本':'网易云未匹配到同一版本');
            return;
          }
          if (provider===qq && match) qqUrl=songUrl('qqmusic',picked.id);
          // QQ search supplies a MID but no duration. Keep the original
          // recording's full length as a lower bound when switching sources.
          if (match && track.durationMs>(picked.durationMs || 0)) picked={...picked,durationMs:track.durationMs};
          const result=provider===qq ? await resolveQQ(picked,options,timeout) :
            await resolveStream(picked,options,timeout);
          timeout.throwIfAborted();
          if (provider===netease && picked.artworkKey)
            result.artwork={neteaseId:picked.id,artworkKey:picked.artworkKey};
          return {...result,audioProvider:provider.id};
        } catch(error) {
          signal.throwIfAborted();
          const name=provider===qq?'QQ 音乐':'网易云';
          const detail=error.code==='UNPLAYABLE' ? error.message :
            name+(!picked?'补查未完成':'音频连接失败或超时');
          issues.push(detail);
        }
      }
      let result;
      if (skipNetease && id==='netease') issues.push('网易云未能开始播放');
      else result=await attempt(catalog,first,false);
      if (!result && tryQQ) result=await attempt(qq,deadline,true);
      if (!result && tryNet) result=await attempt(netease,deadline,true);
      signal.throwIfAborted();
      if (result) return result;
      if (track.fromLibrary)
        throw musicError('UNPLAYABLE',issues.join('。')+'。指定的曲库版本无法播放，已跳过',422);
      const copy=local.listTracks().find(t=>sameRecording(track,t) && local.mediaPath(t.id));
      if (copy) return {fileId:copy.id,source:'本地同曲',audioProvider:'local'};
      const failure=musicError('UNPLAYABLE',[...issues,'未找到同一歌手的本地文件'].join('。'),422);
      if (qqUrl) failure.qqUrl=qqUrl;
      throw failure;
    }

    return {
      id,label,listTracks,search,searchUrl,addTrack,configureCredentials,startLogin,close,
      autoSelect:true,builtin:true,searchInBackground:true,
      ...(id==='netease' && {randomSongs:new RandomSongs(options),hasQQAudio}),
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
            result.catalog.playable=true;
            result.catalog.detail+=!match.stream?'。已找到同一歌手的本地文件':
              match.source==='网易云音乐'?'。网易云公开音频可访问':'。'+match.source+'音频可访问';
          } catch (error) {
            result.catalog.playable=false;
            result.catalog.detail+='。'+(error.code==='UNPLAYABLE'?error.message:'音频检测超时，请稍后再试');
          }
          result.desktop.detail='';
        }
        return result;
      },
      async play(track,{attemptId,signal,checkQQ,skipNetease}) {
        const controller=new AbortController();
        resolving={attemptId,controller};
        try {
          const source=await locate(track,AbortSignal.any([signal,controller.signal]),checkQQ,skipNetease);
          if (!controller.signal.aborted && !signal.aborted) {
            local.assign(track.id,attemptId,source);
            return source.audioProvider;
          }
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
