import {randomInt} from 'node:crypto';
import {normalize, pendingSongMatcher, songQuery} from '../core/commands.js';
import {musicError, neteaseWebGet, webTracks} from './desktop-catalog.js';
import {chooseDiscovery, discoveryRelease, discoverySources, seedSong, similarSource} from './roam.js';

const HOT = '3778678';
const cacheMs = 15 * 60 * 1000;
const invalid = message => musicError('INVALID_INPUT',message,400);
const empty = message => musicError('CATALOG_MISS',message,422);
const titleKey = title => normalize(title).replace(/[\s\p{P}]/gu,'');
const alternate = /翻唱|翻自|二创|改编版|加速|降速|慢速|变速|升调|降调|倍速|慢放|现场|伴奏|串烧|混音|铃声|片段|剪辑|抖音版|纯音乐|钢琴版|吉他版|童声版|喊麦|电音版|dj版|remix|nightcore|slowed|sped[\s-]*up|speed[\s-]*up|(?:^|[([【\-–—:]\s*)live(?:$|[)\]】]|\s+(?:at|in|on|from|version|tour|20\d\d|19\d\d)\b|版)|\s+live$|\b(?:dj|cover|acoustic|instrumental|karaoke|mashup|demo|edit)\b/iu;

function playlistId(input) {
  const tip='请填写网易云公开歌单的分享短链、完整网址或数字 ID';
  if (typeof input!=='string' || input.length>1024) throw invalid(tip);
  let id = input.trim();
  if (!/^\d+$/.test(id)) {
    let url;
    try { url=new URL(id); } catch { throw invalid(tip); }
    if (!['https:','http:'].includes(url.protocol) || url.username || url.password || url.port ||
        !['music.163.com','y.music.163.com','m.music.163.com'].includes(url.hostname)) throw invalid(tip);
    const route = url.hash.startsWith('#/') ? url.hash.slice(1) : url.pathname+url.search;
    const match = /^\/(?:m\/)?(?:playlist|discover\/toplist)(?:\/(\d+))?\/?(?:\?(.*))?$/.exec(route);
    if (!match) throw invalid(tip);
    id = match[1] || new URLSearchParams(match[2]).get('id');
  }
  if (!/^[1-9]\d{0,15}$/.test(id) || !Number.isSafeInteger(Number(id))) throw invalid(tip);
  return id;
}

async function resolvePlaylist(input,http) {
  if (typeof input!=='string' || input.length>1024) return playlistId(input);
  // Share text can include the playlist title and a trailing provider label.
  const short=input.match(/(?:^|[\s\p{Ps}\p{Pe}\p{Pi}\p{Pf}：:，。；、"'])(?:https?:\/\/)?163cn\.tv\/([a-z0-9_-]{1,64})\/?(?=$|[\s\p{Ps}\p{Pe}\p{Pi}\p{Pf}?#，。；、"'])/iu);
  if (!short) return playlistId(input);
  let target;
  try {
    // Only request the fixed short-link host. Validate Location locally and
    // never visit the destination or forward account cookies.
    const response=await http('https://163cn.tv/'+short[1],{
      credentials:'omit',redirect:'manual',signal:AbortSignal.timeout(5000)
    });
    if ([301,302,303,307,308].includes(response.status)) target=response.headers.get('location');
    await response.body?.cancel();
  } catch {
    throw musicError('PROVIDER_UNAVAILABLE','网易云短链接解析失败，请检查网络或改用完整歌单网址');
  }
  if (!target) throw invalid('短链接已失效或无法解析，请重新分享公开歌单');
  try { return playlistId(target); }
  catch { throw invalid('短链接未指向网易云歌单，请复制公开歌单的分享链接'); }
}

export async function randomRule(input,http=fetch) {
  const {source,recent,playlistId:inputId} = input ?? {};
  if (!['off','roam','hot','playlist'].includes(source)) throw invalid('请选择随机歌单来源');
  if (!Number.isInteger(recent) || recent<0 || recent>30) throw invalid('避开最近播放的歌曲数应为 0 至 30 的整数');
  return {source,recent,playlistId:source==='playlist'?await resolvePlaylist(inputId,http):''};
}

function eligible(song) {
  const artists=song?.artists ?? song?.ar;
  const ms=song?.duration ?? song?.dt;
  return song?.originCoverType===1 && Number.isSafeInteger(song.id) && song.id>0 &&
    Array.isArray(artists) && artists.some(a=>Number.isSafeInteger(a?.id) && a.id>0 && a.name) &&
    Number.isSafeInteger(ms) && ms>=90000 && ms<=600000 &&
    !(song.status<0 || song.st<0 || song.noCopyrightRcmd || song.fee===4) &&
    !alternate.test(normalize(song.name)) && !alternate.test(normalize((song.album??song.al)?.name));
}

// Cache public metadata only. No session, audio address or playback claim is
// needed until the selected recording reaches the front of the queue.
export class RandomSongs {
  constructor(options) {
    this.options=options;
    this.entries=new Map();
    this.previousSources=new Set();
  }
  async fetchPlaylist(id) {
    const data=await neteaseWebGet('playlist/detail',{id,n:1000},this.options.fetchImpl || fetch,AbortSignal.timeout(7000));
    const playlist=data.result ?? data.playlist;
    if (String(playlist?.id)!==id || playlist.privacy!==0 || !Array.isArray(playlist.tracks))
      throw empty('无法读取该公开歌单，请核对歌单 ID 和公开状态');
    const pool=this.toPool([{name:playlist.name,songs:playlist.tracks.slice(0,1000)}]);
    if (!pool.tracks.length) throw empty('歌单没有符合条件的原曲，请更换公开歌单');
    return {...pool,name:String(playlist.name||'网易云歌单').slice(0,80)};
  }
  toPool(sources) {
    const tracks=[], titles=new Set(), ids=new Set(), memberIds=new Set();
    let total=0;
    for (const {songs,name,kind} of sources) {
      total+=songs.length;
      const accepted=songs.filter(song=>eligible(song) && (!kind || discoveryRelease(song,kind,alternate)));
      for (const song of accepted) if (song.fee===1) memberIds.add(String(song.id));
      for (let start=0;start<accepted.length;start+=100) {
        const candidates=webTracks(accepted.slice(start,start+100),this.options);
        for (const track of candidates) {
          const key=titleKey(track.title);
          if (!key || titles.has(key) || ids.has(track.id)) continue;
          titles.add(key);
          ids.add(track.id);
          if (kind) track.roamSource=name;
          tracks.push(track);
        }
      }
    }
    return {total,tracks,memberIds};
  }
  async cached(key,load) {
    const entry=this.entries.get(key);
    if (entry && entry.until>Date.now()) return entry.promise;
    const next={until:Date.now()+cacheMs,refillAfter:Date.now()+60000};
    next.promise=load().then(pool=>{
      next.pool=pool;
      return pool;
    }).catch(error=>{
      if (this.entries.get(key)===next) this.entries.delete(key);
      if (error.status===422 || error.code==='PROVIDER_UNAVAILABLE') throw error;
      throw musicError('PROVIDER_UNAVAILABLE','暂时无法读取网易云歌单，请检查网络和歌单公开状态');
    });
    this.entries.set(key,next);
    if (this.entries.size>8) this.entries.delete(this.entries.keys().next().value);
    return next.promise;
  }
  // Small public previews can run out of new, non-member recordings long
  // before the normal expiry. Refresh once, even for simultaneous orders.
  refillIfNeeded(active,history) {
    const entry=this.entries.get('roam');
    if (!entry?.pool || Date.now()<entry.refillAfter || Date.now()>=entry.until) return;
    const {tracks,memberIds}=entry.pool;
    const usable=track=>this.options.neteaseBrowser?.peer || !memberIds.has(track.id);
    const unseen=this.available(tracks,active,history,[]).filter(usable);
    if (unseen.length>2 || unseen.length===tracks.filter(usable).length) return;
    this.entries.delete('roam');
    return entry.pool;
  }
  async pool(rule,history=[],active=[]) {
    if (rule.source==='off') throw empty('随机点歌已关闭');
    if (rule.source!=='roam') {
      const id=rule.source==='hot'?HOT:playlistId(rule.playlistId);
      return this.cached(id,()=>this.fetchPlaylist(id));
    }
    const http=this.options.fetchImpl || fetch;
    const seed=seedSong(history);
    const previous=this.refillIfNeeded(active,history);
    const base=this.cached('roam',async()=>{
      const sources=await discoverySources(http,this.previousSources,alternate).catch(error=>{
        if (!previous) throw error;
        return [];
      });
      const catalog=this.toPool(sources);
      if (!catalog.tracks.length && previous) return previous;
      this.previousSources=new Set(sources.map(s=>s.id));
      return catalog;
    });
    const related=seed && this.cached('similar:'+seed,async()=>
      this.toPool([await similarSource(http,seed)]));
    const [lists,similar]=await Promise.allSettled([base,related]);
    if (!lists.value && !similar.value?.tracks.length) throw lists.reason;
    const tracks=[], ids=new Set(), titles=new Set(), memberIds=new Set();
    let total=0;
    for (const source of [lists.value,similar.value].filter(Boolean)) {
      total+=source.total;
      for (const track of source.tracks) {
        const key=titleKey(track.title);
        if (ids.has(track.id) || titles.has(key)) continue;
        ids.add(track.id);
        titles.add(key);
        tracks.push(track);
        if (source.memberIds.has(track.id)) memberIds.add(track.id);
      }
    }
    if (!tracks.length) throw empty('这批漫游来源没有符合条件的原曲，已跳过');
    return {name:'音乐漫游',total,tracks,memberIds,roam:true,recent:rule.recent};
  }
  async preview(rule,active=[],history=[]) {
    if (rule.source==='off') return {name:'随机点歌已关闭',eligible:0,samples:[],total:0};
    const pool=await this.pool(rule,history,active);
    if (!pool.roam) return {name:pool.name,total:pool.total,eligible:pool.tracks.length,
      samples:pool.tracks.slice(0,5).map(({title,artist})=>({title,artist}))};
    const samples=[];
    const available=this.available(pool.tracks,active,this.excluded(pool,history),[]);
    const temp=[...active];
    for (let i=0;i<Math.min(available.length,5);i++) {
      const track=this.pick(pool,temp,history,[]);
      samples.push({title:track.title,artist:track.artist,source:track.roamSource});
      temp.push({track,provider:'netease'});
    }
    return {name:pool.name,total:pool.total,eligible:available.length,samples,
      sources:new Set(available.map(track=>track.roamSource)).size};
  }
  excluded(pool,recent) {
    return pool.roam ? recent.filter((row,index)=>index<pool.recent || row.status==='skipped') : recent;
  }
  available(tracks,active,recent,attempted) {
    const titles=new Set(), ids=new Set(attempted), pending=new Set();
    for (const row of [...active,...recent]) {
      if (row.track?.title) titles.add(titleKey(row.track.title));
      else if (row.query && !row.searchPlan?.random) {
        const query=normalize(row.query);
        const {id,title,artist}=songQuery(query);
        if (id) {
          if (row.provider==='netease' || row.searchPlan?.order?.includes('netease')) ids.add(id);
        } else {
          if (!artist) titles.add(titleKey(title || query));
          pending.add(query);
        }
      }
      if (row.provider==='netease' && row.track?.id) ids.add(row.track.id);
    }
    const pendingMatch=pendingSongMatcher(pending);
    return tracks.filter(t=>!ids.has(t.id) && !titles.has(titleKey(t.title)) && !pendingMatch(t));
  }
  pick(pool,active,recent,attempted) {
    let candidates=this.available(pool.tracks,active,this.excluded(pool,recent),attempted);
    if (!candidates.length) throw empty(attempted.length ? '没有其他可播放的随机原曲，已跳过'
      : pool.roam ? '本轮漫游没有可选的新歌，稍后会自动更换来源'
      : '歌单中的原曲已在队列或近期播放过，请更换歌单或缩小避重范围');
    // Give a new recording the first try. On a failed stream, prioritise
    // accessible alternatives, still preferring a new song within that set.
    const ordinary = tracks=>{
      const subset=tracks.filter(t=>!pool.memberIds.has(t.id));
      return subset.length ? subset : tracks;
    };
    if (attempted.length) candidates=ordinary(candidates);
    if (pool.roam) {
      const unheard=this.available(candidates,[],recent,[]);
      if (unheard.length) candidates=unheard;
    }
    if (!attempted.length && !this.options.neteaseBrowser?.peer) candidates=ordinary(candidates);
    if (pool.roam) return chooseDiscovery(candidates,active,recent);
    return candidates[randomInt(candidates.length)];
  }
}
