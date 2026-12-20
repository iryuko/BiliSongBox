import { Converter } from 'opencc-js/t2cn';

const platforms = new Map([
  ['qq', 'qqmusic'],
  ['wy', 'netease'],
  ['网易云', 'netease'],
  ['qq音乐', 'qqmusic'],
  ['本地', 'local'],
]);

export function parseCommand(text, defaultProvider) {
  if (typeof text !== 'string' || text.length > 512) return null;
  const match = /^点歌\s*(.+)$/u.exec(text.trim());
  if (!match) return null;
  let query = match[1].trim();
  let provider = defaultProvider;
  const prefix = /^(\S+)\s+(.+)$/u.exec(query);
  if (prefix && platforms.has(prefix[1].toLowerCase())) {
    provider = platforms.get(prefix[1].toLowerCase());
    query = prefix[2].trim();
  }
  return query && query.length <= 180 ? { provider, query } : null;
}

// Copied chat text can include an invisible break or word joiner. Leave
// meaningful combining marks, kana voicing and emoji joiners intact.
const visible = value => String(value ?? '').replace(/[\u200b\u2060\ufeff]/gu,'');

export function normalize(value) {
  return visible(value)
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\s+/gu, ' ')
    .trim();
}

// Keep the boundary for local verification even though the remote catalogue
// should receive plain words. Quoting the title disables implicit splitting.
export function songQuery(input) {
  const text=visible(input).trim().replace(/\s+/gu,' ');
  const id=/^id[:：]\s*([1-9]\d{0,15})$/iu.exec(text)?.[1];
  if (id && Number.isSafeInteger(Number(id))) return {id,keyword:text};
  const quote=/^(《[^》]+》|“[^”]+”|"[^"]+"|「[^」]+」|『[^』]+』)(?:\s+(?:-\s+)?(.+))?$/u.exec(text);
  if (quote) {
    const title=quote[1].slice(1,-1).trim(), artist=quote[2];
    if (title) return {title,artist,quoted:true,keyword:artist ? title+' '+artist : title};
  }
  const pair=/^(.+) - (.+)$/u.exec(text);
  return pair ? {title:pair[1],artist:pair[2],keyword:text.replace(/ - /gu,' ')} : {keyword:text};
}

// These metadata are only for matching a provider response. They never
// become part of the persisted track, browser payload or public overlay.
export const searchNames = Symbol('searchNames');
const variant = /(?:\blive\b|现场|伴奏|remix|翻唱|重制|acoustic|remaster|\bcover\b|instrumental|纯音乐|翻自|二创|降调|升调|加速版|慢速版|慢放版|\bslowed\b|\b(?:sped|speed)\s*up\b|\bnightcore\b|钢琴版|抖音版|卡拉ok|\bkaraoke\b|\bthe first take\b|\btv[ -]size\b)/iu;
const description = /原唱|翻自|原曲|主题[曲歌]|主題[曲歌]|片[头尾]曲|插曲|印象曲|宣传曲|背景音乐|剧场版|(?:动漫|动画|电视剧|电影|遊戲|游戏)《|\b(?:ost|op|ed|opening|ending)\s*\d*$/iu;
const han = /\p{Script=Han}/u;
let simplify;
function simplified(key) {
  if (!han.test(key)) return key;
  simplify ??= Converter({from:'t',to:'cn'});
  return simplify(key);
}

// When switching audio sources, preserve punctuation and word/credit
// boundaries. Loose search keys would make A,B and AB indistinguishable.
export const sameLabel = (a,b) => simplified(normalize(a))===simplified(normalize(b));

function compact(value) {
  // Fold marks on Latin letters only. Japanese voicing (か / が) matters.
  const key = normalize(value).normalize('NFD')
    .replace(/(\p{Script=Latin})\p{M}+/gu,'$1').normalize('NFC')
    .replace(/[ァ-ヶ]/gu,c=>String.fromCharCode(c.charCodeAt(0)-96))
    .replace(/[\s'’"“”‘’.,!！?？、。:·・()[\]【】《》‐‑–—-]+/gu,'');
  return simplified(key);
}
export const sameName = (a,b) => a === b || (!!compact(a) && compact(a) === compact(b));

// OpenCC t2cn handles 澤 → 泽, but leaves the Japanese form 沢 intact.
// Fold common surname variants only for comparing full artist credits.
const surnameForms = {沢:'泽',浜:'滨',広:'广',桜:'樱',辺:'边',瀬:'濑'};
const artistKey = value => compact(value).replace(/\p{Script=Han}/gu,c=>surnameForms[c] ?? c);

// Only use complete credited names, never an arbitrary prefix of a singer.
export function artistNames(name) {
  const value=normalize(name);
  const bracket=/^(.+?)\s*[(【]([^)】]+)[)】]$/u.exec(value);
  const from=/^(.+?) from .+$/u.exec(value);
  const names=[value];
  if (from) names.push(from[1]);
  if (bracket && !variant.test(bracket[2])) names.push(bracket[1],bracket[2]);
  return names.filter(Boolean);
}
function credits(track,verifiedOnly=false) {
  const artist=normalize(track.artist);
  const meta=track[searchNames];
  if (verifiedOnly && meta?.credited) return meta.credited.flatMap(artistNames);
  const names=meta?.artists || artist.split(/\s*[,、/&;]\s*/u);
  return [...new Set([artist,...names.flatMap(artistNames)].filter(Boolean))];
}

function titles(track) {
  const title=normalize(track.title);
  const version=normalize(track.version);
  const extra = new Set();
  if (version) extra.add(title+' '+version);
  const suffix=/^(.+?)\s*[(【\[]([^)】\]]+)[)】\]]$/u.exec(title);
  const tagged=suffix && variant.test(suffix[2]);
  // Only remove known credits or soundtrack notes, never an arbitrary
  // parenthetical, a cover attribution or a version requested by the user.
  const credit=suffix && /^(?:feat(?:uring)?|ft)(?:\.|\s)|^from\s+\S|主题[曲歌]|主題[曲歌]|片[头尾]曲|插曲|印象曲|宣传曲|背景音乐/iu.test(suffix[2]);
  const annotated=credit && !tagged && !/原唱|原曲|翻自|翻唱/iu.test(suffix[2]);
  if (tagged || annotated) extra.add(suffix[1]);
  // Some releases print a translated name alongside the original.
  const main=annotated ? suffix[1] : title;
  const pair=(!annotated && suffix) || /^(.+?)\s+-\s+(.+)$/u.exec(main) ||
    (annotated && /^([\p{Script=Latin}\d' -]+)\s+(\p{Script=Han}+)$/u.exec(main));
  const eastAsian=/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
  if (pair && !variant.test(pair[2]) && !description.test(pair[2]) &&
      eastAsian.test(pair[1])!==eastAsian.test(pair[2]) && /\p{Script=Latin}/u.test(title)) {
    extra.add(pair[1]); extra.add(pair[2]);
  }
  for (const text of track[searchNames]?.titles || []) {
    const alias=normalize(text).replace(/[;；]+$/u,'').trim();
    if (alias && !description.test(alias) && !variant.test(alias)) extra.add(alias);
  }
  return {title,version,tagged,names:[title,...extra]};
}

// Score both orders, but never drop an extra word from the requested artist.
function parts(text,request) {
  const choices=[];
  const add=(name,artist,reversed=false)=>{
    const key=compact(name), singer=artistKey(artist);
    if (key && singer) choices.push({name,artist,key,singer,reversed});
  };
  if (request.quoted) {
    if (request.artist) add(request.title,request.artist);
    return choices;
  }
  if (request.artist) {
    add(request.title,request.artist);
    add(request.artist,request.title,true);
  }
  for (const match of text.matchAll(/ /gu)) {
    const left=text.slice(0,match.index), right=text.slice(match.index+1);
    // A dash inside the catalogue title ("螺旋 - RASEN 9Lana") can coexist
    // with a trailing credit. Do not move an explicit separator into a name.
    if (!request.artist || left.includes(' - ')) add(left,right);
    if (!request.artist || right.includes(' - ')) add(right,left,true);
  }
  return choices;
}

// Random draws can finish before an earlier search. Index the same title
// boundaries and aliases as a normal order, then verify both title and credits.
export function pendingSongMatcher(queries) {
  const index=new Map();
  for (const query of queries) {
    const request=songQuery(query);
    const keys=[compact(request.quoted ? request.title : query),...parts(query,request).map(p=>p.key)];
    for (const key of keys) {
      if (!index.has(key)) index.set(key,new Set());
      index.get(key).add(query);
    }
  }
  return track=>{
    if (!index.size) return false;
    for (const title of titles(track).names) {
      for (const query of index.get(compact(title)) || [])
        if (matchTracks(query,[track]).some(hit=>!hit.corrected)) return true;
    }
    return false;
  };
}

// Only a hint for a second lookup. Re-check both fields against the original
// request even when searching the title by itself.
export function splitHint(query,tracks) {
  const text=normalize(query), request=songQuery(text);
  if (request.title) return request.artist ? {name:request.title,artist:request.artist} : undefined;
  const choices=parts(text,request);
  const keys=new Set(tracks.flatMap(t=>titles(t).names).map(compact));
  const known=new Set(tracks.flatMap(t=>credits(t)).map(artistKey));
  const byLength=(a,b)=>b.key.length-a.key.length;
  return choices.filter(p=>keys.has(p.key)).sort(byLength)[0] ||
    choices.filter(p=>known.has(p.singer)).sort((a,b)=>b.singer.length-a.singer.length)[0];
}

function rank(text, key, choices, request, track, forPlayback) {
  const {title,version,tagged,names}=titles(track);
  const keys = new Set(names.map(compact).filter(Boolean));
  let requested=text, specified=false, reversed=false;
  const printedPair=!request.quoted && title===text && names.includes(request.title) && names.includes(request.artist);
  if (request.artist ? !printedPair : !keys.has(key) && title!==text) {
    const options=choices.filter(part=>keys.has(part.key) &&
      (!request.artist || !part.name.includes(' - ') || title.includes(' - ') || part.name===request.title));
    if (!options.length) return;
    const cover=[2,3].includes(track.originCoverType) && !variant.test(text);
    const artists=new Set(credits(track,cover).map(artistKey));
    const part=options.find(p=>artists.has(p.singer));
    if (!part) return;
    requested=part.name;
    specified=true;
    reversed=part.reversed;
  }
  const exact=sameName(title,requested);
  const versionWanted=variant.test(requested);
  const versionLabel=variant.test(version) || variant.test(normalize(track.album));
  const derivative=[2,3].includes(track.originCoverType) || versionLabel || tagged || /\s+-\s+the first take\b|\s+-\s+from the first take\b/iu.test(title);
  if (track.provider && !versionWanted) {
    if (derivative && !specified) return;
    // Typing an artist is not a request for an instrumental or live edit.
    if ((track.provider==='netease' || (forPlayback && track.provider==='qqmusic')) &&
        (versionLabel || (!exact && (tagged || variant.test(title)))))
      return {unrequested:true};
  }
  const score=(track.registered ? 1 : 0) + (exact ? 20 : 16) + (specified ? (reversed ? 16 : 32) : 0) +
    (track.originCoverType===1 ? 10 : 0) - (derivative && !versionWanted ? 40 : 0);
  return {score,specified};
}

// Single insertion, deletion, substitution or adjacent swap. Work on Unicode
// characters and avoid a full edit-distance matrix for every library entry.
function oneEdit(a,b) {
  if (a.length > b.length) return oneEdit(b,a);
  if (b.length - a.length > 1) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  if (a.length !== b.length) return a.slice(i).join('') === b.slice(i+1).join('');
  return a.slice(i+1).join('') === b.slice(i+1).join('') ||
    (a[i] === b[i+1] && a[i+1] === b[i] && a.slice(i+2).join('') === b.slice(i+2).join(''));
}

function correction(text,choices,request,track) {
  const title = normalize(track.title);
  if ([2,3].includes(track.originCoverType) || variant.test(title) || variant.test(track.version || '') ||
      variant.test(track.album || '') || /[(【\[][^)】\]]+[)】\]]$/u.test(title)) return;
  const artists = new Set(credits(track,true).map(artistKey));
  const credit=choices.find(p=>artists.has(p.singer));
  if (request.artist && !credit) return;
  const requested=credit?.name ?? text;
  // Never treat a trailing, unmatched artist as a typo in the title.
  if (requested.split(' ').length !== title.split(' ').length || variant.test(requested)) return;
  const key = compact(title), query = compact(requested);
  const a = Array.from(query), b = Array.from(key);
  const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(query);
  const min = cjk ? 3 : credit ? 4 : 5;
  if (query === key || Math.min(a.length,b.length) < min) return;
  const missing = b.length-a.length;
  const contains = missing > 0 && missing <= 2 && a.length >= 2*missing && key.includes(query);
  if (!contains && (!credit && missing <= 0 && a.length < 4 || !oneEdit(a,b))) return;
  const similarity=(contains ? (missing === 1 ? 12 : 6) : missing === 1 ? 8 : 4) + (credit ? 20 : 0);
  const score=similarity + (track.originCoverType===1 ? 3 : 0);
  return {score,key,similarity,credited:!!credit,completion:contains && missing===1 && requested===text};
}

// A close spelling is never proof that a different singer was requested.
// These candidates are only for the operator, never for automatic playback,
// artist lookups, cover resolution or cross-platform recording verification.
function suggestionsFor(choices,results) {
  const valid=choices.filter(p=>!variant.test(p.artist) &&
    Array.from(p.singer).length >= (han.test(p.singer) ? 3 : 4));
  const short=choices.filter(p=>/^\p{Script=Han}{2}$/u.test(p.key));
  if (!valid.length && !short.length) return [];
  const suggestions=new Map();
  for (const track of results) {
    if (!track?.title || track.id==null || [2,3].includes(track.originCoverType) ||
        [track.title,track.version,track.album].some(v=>variant.test(normalize(v)))) continue;
    const names=titles(track).names.map(compact);
    const artists=credits(track,true);
    const shortTitle=short.some(part=>artists.some(name=>artistKey(name)===part.singer) &&
      names.some(key=>/^\p{Script=Han}{2}$/u.test(key) && key!==part.key && oneEdit([...key],[...part.key])));
    const closeArtist=valid.some(part=>{
      if (!names.includes(part.key)) return false;
      return artists.some(name=>{
        const singer=artistKey(name);
        // A dropped last letter also counts, but only for confirmation.
        return singer!==part.singer && oneEdit(Array.from(part.singer),Array.from(singer));
      });
    });
    if (!shortTitle && !closeArtist) continue;
    const id=String(track.id);
    suggestions.set(id,{...track,id,needsChoice:true});
    if (suggestions.size===5) break;
  }
  return [...suggestions.values()];
}

// Directory counts include related versions. Only select a version for
// playback when it also passes the version and ambiguity checks.
export function selectionMatches(query, tracks) {
  return matchTracks(query, tracks, {suggest:true,forPlayback:true});
}

export function matchTracks(query, results, {suggest=false,forPlayback=false,limit=25}={}) {
  const normalized=normalize(query);
  const request=songQuery(normalized);
  if (request.id) return results.filter(t=>t?.provider==='netease' && String(t.id)===request.id && t.title && t.artist).slice(0,1);
  const text=request.quoted ? request.keyword : normalized;
  const key=compact(text), choices=parts(text,request);
  const unique = new Map();
  let artistVersion=false;
  let index = 0;
  for (const track of results) {
    const position = index++;
    if (!track || track.id == null || !track.title) continue;
    const ranked = rank(text,key,choices,request,track,forPlayback);
    if (ranked?.unrequested) { artistVersion=true; continue; }
    const near = ranked ? null : correction(text,choices,request,track);
    if (!ranked && !near) continue;
    const score = ranked?.score ?? near.score;
    const id = String(track.id);
    if (!unique.has(id) || unique.get(id).score < score)
      unique.set(id, {score,position,near,specified:ranked?.specified,track:{...track,id}});
  }
  // "Title Artist" can itself be the name of an unrelated upload.
  // A credited version in the results supplies evidence of the boundary.
  const rows = [...unique.values()].filter(row=>!artistVersion || row.specified);
  const exact = rows.filter(row=>!row.near);
  const top = rows.filter(row=>row.position<3 && row.near?.completion && row.track.provider && !row.track.registered);
  // A platform can lead with several recordings of the same longer name
  // while unrelated exact names occur far down the list. Require independent
  // artists, a one-character completion and no exact hit in the first five.
  const consensus = top.length === 3 && top.every(r=>r.near.key===top[0].near.key) &&
    new Set(top.map(r=>normalize(r.track.artist))).size > 1 &&
    !exact.some(r=>r.position<5 || r.track.registered);
  const chosen = consensus ? rows.filter(r=>r.near?.key===top[0].near.key)
    : exact.length ? exact : rows;
  chosen.sort((a,b)=>b.score-a.score);
  if (suggest && !artistVersion && !exact.some(row=>row.specified)) {
    const confirm=({track})=>({...track,needsChoice:true});
    if (!chosen[0]?.near?.credited) {
      // An alternative reading can coexist with an exact whole title.
      // Include the literal title too so the operator can disambiguate.
      const alternatives=suggestionsFor(choices,results);
      if (alternatives.length) return [...alternatives,...exact.slice(0,2).map(confirm)];
      if (exact.length) {
        const typo=rows.find(r=>r.near?.credited);
        if (typo) return [confirm(typo),...exact.slice(0,2).map(confirm)];
      }
    }
    if (chosen[0]?.near) {
      const tied=chosen.filter(row=>row.near.similarity===chosen[0].near.similarity);
      if (new Set(tied.map(row=>row.near.key)).size>1) return tied.slice(0,5).map(confirm);
    }
  }
  return chosen.slice(0,limit)
    .map(({track,near})=>near ? {...track,corrected:true} : track);
}
