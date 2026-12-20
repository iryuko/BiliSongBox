import { randomInt } from 'node:crypto';
import { normalize } from '../core/commands.js';
import { musicError, neteaseWebGet } from './desktop-catalog.js';

// NetEase public chart IDs. Rotate the partner-rated lists separately from
// genre charts so a large genre list cannot crowd out the other sources.
const rated = [12768855486, 12911379734];
const genres = [5059644681, 5059633707, 5059661515, 71385702, 2809577409, 5059642708];
const promotional = /短视频(?:热|神|爆)|(?:抖音|快手|全网|网红)(?:热门|爆款|神曲|热播|热搜)|(?:高潮|副歌|循环|卡点|鼓点|车载|喊麦|翻录|片头|片尾|清唱)版|原唱\s*[:：]|(?:ai|人工智能)\s*(?:翻|仿|模仿)|\b(?:bootleg|rework|mash-up|ringtone)\b|\b\d+(?:\.\d+)?\s*[x×]\s*(?:版|速度|speed)/iu;
const shortened = /(?:\btv[\s-]*(?:size|mix|edit|ver(?:sion)?\b|版|サイズ)|\bshort[\s-]*(?:edit|ver(?:sion)?\b|mix)|试听版|节选版)/iu;
const pick = values => values[randomInt(values.length)];
const prefer = (values, condition) => {
  const preferred = values.filter(condition);
  return preferred.length ? preferred : values;
};
const artistKey = track => normalize(track.artist).split(' / ')[0];
const positive = n => Number.isSafeInteger(n) && n > 0;
const specialties = /古典|器乐|轻音乐|钢琴|独奏|戏剧|戏曲|京剧|越剧|纯音|交响|台词|对白|有声书|助眠|白噪音/u;

export function discoveryRelease(song, kind, alternate) {
  const album = song.album ?? song.al;
  if (!positive(album?.id) || !normalize(album.name) ||
      !(positive(album.publishTime) || positive(song.publishTime))) return false;
  // The similar-song endpoint and genre charts have no curator rating.
  // Require an extra release credit there. Preserve independent releases
  // with a missing label in featured playlists and partner-rated charts.
  if ((kind==='similar' || kind==='genre') && !normalize(album.company)) return false;
  const original = song.originSongSimpleData?.songId;
  if (original && String(original)!==String(song.id)) return false;
  const aliases = [song.alias,song.alia].flatMap(list=>Array.isArray(list)?list:[]);
  return !aliases.some(alias=>alternate.test(normalize(alias))) &&
    ![song.name,album.name,...aliases].some(text=>promotional.test(normalize(text)) || shortened.test(normalize(text)));
}

function choosePlaylists(playlists, previous, alternate) {
  const options = playlists.filter(p=>positive(p?.id) && p.highQuality===true && p.privacy===0 &&
    p.trackCount>=15 && normalize(p.name) && !alternate.test(normalize(p.name)) &&
    !specialties.test(p.name) && !(Array.isArray(p.tags) && p.tags.some(tag=>specialties.test(tag))) &&
    !promotional.test(normalize(p.name)));
  const selected = [], tags = new Set();
  const tag = p => normalize(p.tags?.[0]);
  while (selected.length<3) {
    const available=options.filter(p=>!selected.some(s=>s.id===p.id));
    if (!available.length) break;
    const fresh=prefer(available,p=>!previous.has(p.id));
    const choice=pick(prefer(fresh,p=>!tags.has(tag(p))));
    selected.push(choice);
    tags.add(tag(choice));
  }
  return selected;
}

const get = (fetchImpl,route,params) =>
  neteaseWebGet(route,params,fetchImpl,AbortSignal.timeout(2800));

async function list(fetchImpl, id, kind) {
  const data=await get(fetchImpl,'playlist/detail',{id,n:100});
  const p=data.result ?? data.playlist;
  if (String(p?.id)!==String(id) || p.privacy!==0 || !Array.isArray(p.tracks) ||
      (kind==='featured' && p.highQuality!==true)) return null;
  return {id,kind,name:String(p.name||'网易云精选').slice(0,60),songs:p.tracks.slice(0,100)};
}

export async function discoverySources(fetchImpl, previous, alternate) {
  const chart = (ids,kind) => list(fetchImpl,pick(prefer(ids,id=>!previous.has(id))),kind);
  async function featured() {
    const data=await get(fetchImpl,'playlist/highquality/list',{cat:'全部',limit:100});
    const selected=choosePlaylists(data.playlists,previous,alternate);
    const details=await Promise.allSettled(selected.map(p=>list(fetchImpl,p.id,'featured')));
    return details.map(r=>r.value).filter(Boolean);
  }
  const results=await Promise.allSettled([featured(),chart(rated,'rated'),chart(genres,'genre')]);
  const sources=results.flatMap(r=>r.value||[]);
  if (!sources.length && results.some(r=>r.status==='rejected'))
    throw musicError('PROVIDER_UNAVAILABLE','暂时无法读取网易云漫游来源，请稍后重试');
  return sources;
}

export function seedSong(history) {
  // Use exactly one deliberately requested, completed track. Never seed
  // another recommendation from a skip, a local file or an automatic pick.
  return history.find(row=>row.status==='done' && row.provider==='netease' && !row.random &&
    /^[1-9]\d{0,15}$/.test(row.track?.id))?.track.id;
}

export async function similarSource(fetchImpl,songid) {
  const data=await get(fetchImpl,'discovery/simiSong',{songid,limit:10,offset:0});
  return {kind:'similar',name:'相似歌曲',songs:Array.isArray(data.songs)?data.songs.slice(0,10):[]};
}

// Sample a source and an artist first. Neither a 100-song chart nor an
// artist with many releases should get 100 independent lottery tickets.
export function chooseDiscovery(candidates, active, history) {
  const occupied=[...active.toReversed(),...history.slice(0,5)].map(row=>row.track).filter(Boolean);
  const artists=new Set(occupied.map(artistKey));
  const varied=prefer(candidates,t=>!artists.has(artistKey(t)));
  const previous = new Set(occupied.slice(0,2).map(t=>t.roamSource));
  const groups=Map.groupBy(prefer(varied,t=>!previous.has(t.roamSource)),t=>t.roamSource);
  const singers=Map.groupBy(pick([...groups.values()]),artistKey);
  return pick(pick([...singers.values()]));
}
