import { songQuery, splitHint, artistNames, matchTracks, normalize, sameName, searchNames, selectionMatches } from '../core/commands.js';
import { neteaseArtworkKey } from './artwork.js';
import { findNcmCli, ncmProcessEnv } from './native/netease-cli.js';
import path from 'node:path';
import QRCode from 'qrcode';

export function musicError(code, message, status = 503) {
  return Object.assign(new Error(message), { code, status });
}

function invalid(message) {
  return musicError('INVALID_INPUT', message, 400);
}

function textField(value, max, name, required = false) {
  if (value === undefined || value === null) value = '';
  if (typeof value !== 'string' || /[\u0000-\u001f\u007f]/u.test(value)) throw invalid(name + '格式有误');
  const s = value.trim();
  if (s.length > max || (required && !s)) throw invalid('请填写有效的' + name);
  return s;
}

function publicId(provider, id) {
  if (provider === 'netease') {
    return /^[1-9]\d{0,15}$/u.test(id) && Number.isSafeInteger(Number(id));
  }
  return /^[a-zA-Z0-9]{14}$/u.test(id);
}

export function songUrl(provider, id) {
  if (!publicId(provider, id)) throw invalid('歌曲 ID 格式有误');
  return provider === 'netease' ? 'https://music.163.com/song?id=' + id
    : 'https://y.qq.com/n/ryqq_v2/songDetail/' + id;
}

function officialUrl(value) {
  let u;
  try { u = new URL(value); } catch { throw invalid('请粘贴官方歌曲详情页链接'); }
  if (!['https:', 'http:'].includes(u.protocol) || u.username || u.password || u.port || String(value).length > 2048) {
    throw invalid('请粘贴官方歌曲详情页链接');
  }
  return u;
}

function idFromUrl(provider, value) {
  let u = officialUrl(value);
  let id;
  if (provider === 'netease' && ['music.163.com','y.music.163.com','m.music.163.com'].includes(u.hostname)) {
    if (u.pathname === '/' && u.hash.startsWith('#/song?')) u = new URL(u.hash.slice(1), u.origin);
    const m = /^\/(?:m\/)?song(?:\/(\d+))?\/?$/u.exec(u.pathname);
    if (m) id = m[1] || u.searchParams.get('id');
  } else if (provider === 'qqmusic' && u.hostname === 'i2.y.qq.com') {
    id = /^\/a\/song\/([a-zA-Z0-9]+)\/?$/u.exec(u.pathname)?.[1];
  } else if (provider === 'qqmusic' && ['y.qq.com','i.y.qq.com'].includes(u.hostname)) {
    const m = /^\/n\/(?:ryqq(?:_v2)?\/songDetail\/([a-zA-Z0-9]+)\/?|yqq\/song\/([a-zA-Z0-9]+)\.html)$/u.exec(u.pathname);
    if (m) id = m[1] || m[2];
    else if (['/v8/playsong.html','/n2/m/share/details/song.html'].includes(u.pathname)) id = u.searchParams.get('songmid');
  }
  if (!id || !publicId(provider, id)) throw invalid('请选择相应平台的单曲详情链接，短链接可先在浏览器展开');
  return id;
}

export function trackFromInput(provider, source, { registered = false } = {}) {
  if (!source || typeof source !== 'object') throw invalid('缺少曲目信息');
  const id = registered || source.url ? idFromUrl(provider, source.url) : String(source.id ?? '');
  if (source.id !== undefined && String(source.id) !== id) throw invalid('歌曲 ID 与详情链接不一致');
  const url = songUrl(provider, id);
  const track = {
    id, provider, title: textField(source.title, 240, '歌名', true),
    artist: textField(source.artist, 300, '歌手', true), url
  };
  for (const [key, label] of [['album','专辑'], ['version','版本']]) {
    const value = textField(source[key], 240, label);
    if (value) track[key] = value;
  }
  if (source.durationMs !== undefined && source.durationMs !== null && source.durationMs !== '') {
    const n = Number(source.durationMs);
    if (!Number.isSafeInteger(n) || n <= 0) throw invalid('时长须填写正整数毫秒数');
    track.durationMs = n;
  }
  // Availability is a property of a particular CLI result, never an authorization supplied by a form.
  if (!registered && source.playable === false) track.playable = false;
  return track;
}

export function searchLink(provider, query) {
  const q = encodeURIComponent(String(query ?? '').slice(0, 180));
  return provider === 'netease' ? 'https://music.163.com/#/search/m/?s=' + q + '&type=1'
    : 'https://y.qq.com/n/ryqq_v2/search?w=' + q;
}

export function localMatches(query, tracks) {
  const words = normalize(query).split(' ').filter(w => w && w !== '-');
  const hits = tracks.filter(track => {
    const full = normalize([track.title, track.artist, track.album, track.version].filter(Boolean).join(' '));
    return words.length && words.every(word => full.includes(word));
  });
  return hits.length ? hits : matchTracks(query,tracks);
}

function classifySearchError(code, message) {
  if (Number(code) === 429 || /限流|频繁|请求总量超限|rate.?limit|too many requests/iu.test(message)) {
    return musicError('RATE_LIMIT', '音乐检索服务正在限流，请稍后再试', 429);
  }
  if ([401,403].includes(Number(code)) || /未登录|先登录|未授权|鉴权失败|(?:登录|凭证)过期|签名(?:验证|校验)?(?:不匹配|失败|错误)|未设置|API\s*Key|unauthoriz|not logged|invalid signature/iu.test(message)) {
    return musicError('LOGIN_REQUIRED', '请检查所配置检索服务的授权或登录状态', 503);
  }
  return musicError('PROVIDER_UNAVAILABLE', '音乐检索服务暂时不可用，请核对配置与网络');
}

function classifyNcmError(code, message) {
  if (/非法\s*app\s*id|invalid\s+app\s*id|app\s*id(?:参数)?(?:无效|非法)/iu.test(message)) {
    return musicError('LOGIN_REQUIRED', '网易云拒绝了当前 AppID。请从「云音乐CLI → 进入应用详情」复制 AppID 和同页的 PrivateKey，重新保存后再点目录授权。', 422);
  }
  if (/签名(?:验证|校验)?(?:不匹配|失败|错误)|invalid signature/iu.test(message)) {
    return musicError('LOGIN_REQUIRED', '网易云签名验证失败。请从同一应用详情重新复制 AppID 和 PrivateKey，保存后重试。', 422);
  }
  return classifySearchError(code, message);
}

async function runNcm(options, args, signal) {
  const entry = await findNcmCli(options.ncmProfileDir ? {...options.env,BILISONGBOX_NCM_CLI:'auto'} : options.env);
  signal?.throwIfAborted();
  if (!entry) throw musicError('PROVIDER_UNAVAILABLE', '未找到网易云官方工具。请安装 @music163/ncm-cli@0.1.7，再检测连接');
  let stdout = '';
  try {
    ({stdout} = await options.runFile(process.execPath, [entry, ...args, '--output', 'json'],
      {signal, windowsHide:true, timeout:12000, maxBuffer:2 * 1024 * 1024, shell:false,
        cwd:path.dirname(entry), env:ncmProcessEnv(options.env, options.ncmProfileDir)}));
    if (args[0] === 'config') {
      if (!stdout.includes('已设置 ' + args[2])) throw new Error('Configuration was not confirmed');
      return;
    }
    return JSON.parse(stdout.replace(/^\uFEFF/u,'').trim());
  } catch (err) {
    if (signal?.reason?.name === 'TimeoutError' || err.killed || err.name === 'TimeoutError') {
      const step = {config:'保存凭据',login:'目录授权',search:'查歌',artist:'查歌手作品'}[args[0]];
      throw musicError('PROVIDER_UNAVAILABLE','网易云' + step + '超时。请检查网络并重试，暂时无法确认授权状态。',504);
    }
    signal?.throwIfAborted();
    const message = String(err.stdout || stdout) + ' ' + String(err.stderr || '');
    if (/unknown command ['"]search['"]/iu.test(message))
      throw musicError('PROVIDER_UNAVAILABLE','网易云官方工具未加载查歌命令。请完成目录授权，再点「测试查歌与客户端」');
    if (/API\s*key\s*未设置/iu.test(message)) {
      throw musicError('LOGIN_REQUIRED', '请先在连接设置保存网易云开放平台的 App ID 和 Private Key，再发起目录授权');
    }
    throw classifyNcmError(err.code, message);
  }
}

export async function configureNcmApp(options, appId, keyFile, signal) {
  await runNcm(options, ['config', 'set', 'appId', appId], signal);
  await runNcm(options, ['config', 'set', 'privateKey', keyFile], signal);
}

function approvedNcmLoginUrl(candidate) {
  if (typeof candidate !== 'string' || candidate.length > 2048) return null;
  try {
    const url = new URL(candidate);
    const owned = target => target.protocol === 'https:' && !target.port && !target.username && !target.password &&
      (target.hostname === 'music.163.com' || target.hostname.endsWith('.music.163.com'));
    if (!owned(url) || url.href.length > 2048) return null;
    for (const value of url.searchParams.values()) {
      if (/^(?:[a-z][a-z\d+.\-]*:|\/\/)/iu.test(value) && !owned(new URL(value,url))) return null;
    }
    if (/access[_-]?token|refresh[_-]?token|private[_-]?key|client[_-]?secret|password|(?:[?&#]|%26)token=/iu.test(decodeURIComponent(url.href))) return null;
    return url;
  } catch { return null; }
}

async function ncmLoginTarget(candidate, fetchImpl, signal) {
  // The released CLI also returns an opaque short link for the phone scanner.
  if (typeof candidate !== 'string' || !/^https:\/\/163cn\.tv\/[a-z\d_-]{1,128}$/iu.test(candidate)) {
    return approvedNcmLoginUrl(candidate);
  }
  let response;
  try {
    response = await fetchImpl(candidate,{method:'GET',redirect:'manual',credentials:'omit',signal});
    await response.body?.cancel();
  } catch {
    signal?.throwIfAborted();
    throw musicError('PROVIDER_UNAVAILABLE','暂时无法连接网易云扫码短链服务，请重新获取二维码');
  }
  if (![301,302,303,307,308].includes(response.status)) return null;
  const target = approvedNcmLoginUrl(response.headers.get('location'));
  return target?.origin === 'https://music.163.com' && target.pathname === '/st/platform/scanlogin' &&
    !target.hash && target.searchParams.getAll('codekey').length === 1 && target.searchParams.get('codekey') ? target : null;
}

export async function startNcmLogin(options, signal) {
  const state = await runNcm(options, ['login', '--check'], signal);
  if (state?.success === true) return {status:'already_authorized', detail:'官方工具已登录。可以测试目录搜索'};
  const issue = classifyNcmError(state?.code, String(state?.message ?? ''));
  if (issue.code !== 'LOGIN_REQUIRED' || issue.status === 422) throw issue;
  const challenge = await runNcm(options, ['login', '--background'], signal);
  if (challenge?.success !== true) throw classifyNcmError(challenge?.code, String(challenge?.message ?? ''));
  for (const candidate of new Set([challenge.qrCodeUrl,challenge.clickableUrl])) {
    const target = await ncmLoginTarget(candidate,options.fetchImpl,signal);
    if (!target) continue;
    const qrDataUrl = await QRCode.toDataURL(candidate,{errorCorrectionLevel:'M',margin:4,scale:6});
    return {status:'authorization_required',url:target.href,qrDataUrl,
      detail:'用手机网易云音乐 App 扫码并确认，然后回到点歌台测试查歌。'};
  }
  throw musicError('PROVIDER_UNAVAILABLE','网易云返回的扫码地址暂时无法验证，请重新获取二维码');
}

async function officialSearch(options, query, signal) {
  if (options.checkNcmLogin) {
    const state = await runNcm(options, ['login', '--check'], signal);
    if (state?.success !== true) throw classifyNcmError(state?.code, String(state?.message || '未登录'));
  }
  const records = await ncmSongs(options,songQuery(query).keyword,signal);
  const tracks = ncmTracks(records,options);
  if (records.length && !tracks.length) throw musicError('PROVIDER_UNAVAILABLE','网易云返回的记录缺少可核对的单曲 ID、歌名或歌手');
  if (matchTracks(query, tracks).length) return tracks;

  // A CLI song search can omit the recording even with the exact artist.
  // Look up at most one artist. An attribution in a cover title is only a
  // search hint, never a match. Never store encrypted artist IDs in the queue.
  const supplemental = await artistMatch(options,query,records,signal);
  return [...supplemental,...tracks];
}

async function ncmSongs(options, query, signal) {
  const output = await runNcm(options, ['search','song','--keyword='+query,'--userInput=搜索 '+query], signal);
  if (Number(output?.code) !== 200 || !Array.isArray(output?.data?.records))
    throw classifyNcmError(output?.code, String(output?.message ?? ''));
  return output.data.records.slice(0,100);
}

function ncmTracks(records,options,artist) {
  const tracks = [];
  for (const r of records) {
    if (!r || !Array.isArray(r.artists)) continue;
    try {
      // The directory flag is not a guarantee about the separate public
      // player. Keep the original recording ranked even if audio is unavailable.
      const restricted = r.visible === false || r.playFlag === false;
      const clientOnly = restricted && !options.builtin && options.env.BILISONGBOX_NETEASE_HANDOFF === '1';
      const track = trackFromInput('netease', {id:r.originalId, title:r.name,
        artist:r.artists.map(a => a?.name).filter(Boolean).join(' / '), album:r.album?.name,
        durationMs:r.duration > 0 ? r.duration : undefined, playable:!restricted || clientOnly});
      const names=a=>[a?.name,...aliases(a),...(artist && a?.id===artist.id ? aliases(artist) : [])];
      const credited=r.artists.filter(a=>a?.id!==0);
      track[searchNames]={titles:aliases(r),artists:r.artists.flatMap(names),
        ...(credited.length<r.artists.length && {credited:credited.flatMap(names)})};
      if (clientOnly) track.clientOnly = true;
      if (restricted && options.builtin) track.catalogRestricted = true;
      if ([1,2,3].includes(r.originCoverType)) track.originCoverType = r.originCoverType;
      const artworkKey = neteaseArtworkKey(r.album?.picUrl);
      if (artworkKey) track.artworkKey = artworkKey;
      tracks.push(track);
    } catch (e) { if (e.code !== 'INVALID_INPUT') throw e; }
  }
  return tracks;
}

async function artistMatch(options,query,records,signal) {
  const text = normalize(songQuery(query).keyword);
  const artists = rows => rows.flatMap(r=>Array.isArray(r?.artists) ? r.artists : [])
    .filter(a=>typeof a?.id === 'string' && a.id.length <= 1024 && !/[\0\r\n]/u.test(a.id) && normalize(a.name));
  let artist = artists(records).filter(a=>text.endsWith(' '+normalize(a.name)) || text.startsWith(normalize(a.name)+' '))
    .sort((a,b)=>b.name.length-a.name.length)[0];
  if (!artist) {
    const hint = artistHint(text,records);
    if (!hint) return [];
    artist = artists(records).find(a=>normalize(a.name)===hint);
    if (!artist) artist = artists(await ncmSongs(options,hint,signal)).find(a=>normalize(a.name)===hint);
  }
  if (!artist) return [];
  const result = await runNcm(options,['artist','songs','--artistId='+artist.id,'--limit=100','--offset=0',
    '--startTime=1','--endTime='+Date.now(),'--userInput=查询'+artist.name+'的歌曲'],signal);
  if (Number(result?.code)!==200 || !Array.isArray(result?.data))
    throw classifyNcmError(result?.code,String(result?.message ?? ''));
  return matchTracks(query,ncmTracks(result.data.slice(0,100),options)
    .filter(t=>t.artist.split(' / ').some(name=>normalize(name)===normalize(artist.name))));
}

// Web results use public numeric IDs and two different shapes for songs.
// Search and details never need (or receive) the listener's session.
export async function neteaseWebGet(route, params, fetchImpl, signal) {
  const url = new URL('/api/' + route, 'https://music.163.com');
  url.search = new URLSearchParams(params);
  let response, body;
  try {
    response = await fetchImpl(url,{headers:{accept:'application/json'},credentials:'omit',redirect:'error',signal});
    if (response.ok) body = await response.json();
    else await response.body?.cancel();
  } catch {
    signal?.throwIfAborted();
    throw musicError('PROVIDER_UNAVAILABLE','暂时无法读取网易云网页，请检查网络');
  }
  if (!response.ok || body?.code !== 200) throw classifySearchError(response.ok ? body?.code : response.status,String(body?.message || body?.msg || ''));
  return body;
}

// NetEase uses different field names in song search, detail and artist
// results. Keep only short labels and do not expose provider IDs as aliases.
function aliases(record) {
  return [record?.transNames,record?.tns,record?.transName,record?.trans,record?.alias,record?.alia]
    .flatMap(v=>Array.isArray(v)?v.slice(0,8):[v])
    .filter(v=>typeof v==='string' && v.length<=180 && !/[\0\r\n]/u.test(v) && v.trim());
}

export function webTracks(songs,options,artist) {
  if (!Array.isArray(songs)) throw musicError('PROVIDER_UNAVAILABLE','网易云网页未返回歌曲列表');
  return ncmTracks(songs.slice(0,100).map(r=>({
    originalId:r?.id, name:r?.name, alias:aliases(r), originCoverType:r?.originCoverType,
    duration:r?.duration ?? r?.dt,
    artists:r?.artists ?? r?.ar, album:r?.album ?? r?.al
  })),options,artist);
}

function artistHint(text,records) {
  for (const record of records) {
    const name = normalize(record?.name);
    const hint = name.match(/[(【](?:翻自|原唱|cover)\s*[:：]?\s*([^)】]{1,60})[)】]/iu)?.[1]?.trim();
    if (hint && (text===name.split(/[(【]/u)[0].trim() || text.endsWith(' '+hint) || text.startsWith(hint+' ')))
      return hint;
  }
}

// Cache successful public metadata per provider, never account-specific
// playback or login results. Repeated requests still occupy separate slots.
const webCatalogs=new WeakMap();
async function catalogGet(options,route,params,signal) {
  signal?.throwIfAborted();
  if (!webCatalogs.has(options)) webCatalogs.set(options,new Map());
  const cache=webCatalogs.get(options);
  const key=route+'?'+new URLSearchParams(params);
  const hit=cache.get(key);
  if (hit && hit.until>Date.now()) return hit.data;
  let data=await neteaseWebGet(route,params,options.fetchImpl,signal);
  const entries=data.result?.songs ?? data.result?.artists ?? data.songs;
  if (route==='artist/introduction') data={heading:typeof data.briefDesc==='string' ? data.briefDesc.slice(0,180) : ''};
  if (data.heading || (Array.isArray(entries) && entries.length)) {
    cache.set(key,{data,until:Date.now()+120000});
    if (cache.size>48) cache.delete(cache.keys().next().value);
  }
  return data;
}

// A search result can be a cover crediting the original artist with ID
// zero. Follow the catalogue's explicit link once, and recheck both IDs,
// the title and the user's artist before offering the original recording.
async function originals(query,tracks,details,get,options) {
  if (matchTracks(query,tracks).some(t=>t.originCoverType===1)) return [];
  const links=new Map();
  for (const song of details) {
    const ref=song?.originSongSimpleData;
    if (![2,3].includes(song?.originCoverType) || !Number.isSafeInteger(ref?.songId) || ref.songId<=0 ||
        !Array.isArray(ref.artists) || !tracks.some(t=>t.id===String(song.id) && t.title===song.name) ||
        tracks.some(t=>t.id===String(ref.songId))) continue;
    const [candidate]=webTracks([{...ref,id:ref.songId}],options);
    if (!matchTracks(query,[candidate]).length) continue;
    const ids=ref.artists.map(a=>a?.id).filter(id=>Number.isSafeInteger(id) && id>0);
    if (ids.length) links.set(ref.songId,{title:ref.name,ids});
    if (links.size===5) break;
  }
  if (!links.size) return [];
  const data=await get('song/detail',{ids:JSON.stringify([...links.keys()])});
  if (!Array.isArray(data.songs)) return [];
  return webTracks(data.songs.filter(s=>{
    const ref=links.get(s?.id);
    const artists=s?.artists ?? s?.ar;
    return ref && s.originCoverType===1 && ref.title===s.name && Array.isArray(artists) &&
      ref.ids.every(id=>artists.some(a=>a?.id===id));
  }),options).filter(t=>matchTracks(query,[t]).length);
}

// Some Japanese artists list a Latin spelling only in the introductory
// name block. Never match collaborations or names mentioned in the prose.
async function profileAlias(artist,hint,get) {
  const latin=/^\p{Script=Latin}{2,}[-'\p{Script=Latin}]* \p{Script=Latin}{2,}[-'\p{Script=Latin}]*$/u;
  if (!latin.test(hint) || !/\p{Script=Han}/u.test(artist.name)) return;
  const {heading}=await get('artist/introduction',{id:artist.id});
  const block=/^([^()]{1,60})\(([^()]{1,110})\)/u.exec(normalize(heading));
  if (!block || !sameName(block[1],artist.name)) return;
  for (const name of block[2].split(/[,、;／/]/u).map(normalize)) {
    if (!latin.test(name)) continue;
    if (sameName(name,hint) || sameName(name.split(' ').reverse().join(' '),hint))
      return {...artist,alias:[hint]};
  }
}

async function webSearch(options,query,signal) {
  const get = (route, params)=>catalogGet(options,route,params,signal);
  const search = (s,type,limit,offset=0)=>get('search/get/web',{s,type,limit,offset});
  const request=songQuery(query);
  if (request.id) {
    const result=await get('song/detail',{ids:JSON.stringify([Number(request.id)])});
    return webTracks(result.songs,options).filter(track=>track.id===request.id);
  }
  const {result} = await search(request.keyword,1,50);
  const initial=result?.songs ?? (result?.songCount===0 ? [] : null);
  let tracks = webTracks(initial,options);
  const songs=initial.slice(0,50);
  const first=matchTracks(query,tracks,{suggest:true})[0];
  const split=splitHint(query,tracks);
  const words=request.keyword.split(' ');
  // A literal two-word upload can hide the requested title + artist.
  // Spend at most one additional song search before the artist lookup.
  const possiblePair=words.length>1 && (/^\p{Script=Latin}/u.test(words[0]) ||
    (words.length===2 && /\p{Script=Han}/u.test(words[0])));
  const collision=!request.title && first && sameName(first.title,request.keyword) && (split || possiblePair);
  let supplemented=false;
  if (!first || first.corrected || first.needsChoice || collision) {
    const title=split?.name || (!request.quoted && possiblePair ? words[0] : '') ||
      (!request.quoted && !tracks.length && words.length>1 ? words.slice(0,-1).join(' ') : '');
    const more=!title && songs.length===50 && result?.songCount>songs.length;
    if (title || more) {
      supplemented=true;
      try {
        // Use the remaining space in webTracks' 100-song window. A new
        // recording can sit below 50 popular songs with the same name.
        const page=await search(title || request.keyword,1,100-songs.length,more ? songs.length : 0);
        const seen=new Set(songs.map(s=>s?.id));
        for (const s of page.result?.songs || []) {
          if (seen.has(s?.id)) continue;
          seen.add(s?.id);
          songs.push(s);
        }
        tracks=webTracks(songs,options);
      } catch (error) {
        signal?.throwIfAborted();
        if (!first || error.code==='RATE_LIMIT') throw error;
      }
    }
  }
  const enrich = async candidates=>{
    // One batch for plausible recordings; keep the order of the search.
    const ids = candidates.map(t=>Number(t.id));
    try {
      const data=await get('song/detail',{ids:JSON.stringify(ids)});
      const details=webTracks(data.songs,options);
      for (const track of tracks) {
        const detail = details.find(d=>d.id===track.id && d.title===track.title && d.artist===track.artist);
        if (detail?.originCoverType) track.originCoverType = detail.originCoverType;
        if (detail?.[searchNames].credited) track[searchNames].credited=detail[searchNames].credited;
        if (detail?.artworkKey) track.artworkKey = detail.artworkKey;
      }
      tracks.unshift(...await originals(query,tracks,data.songs,get,options));
    } catch (err) {
      signal?.throwIfAborted();
      if (err.code==='RATE_LIMIT') throw err;
    }
  };
  // The UI only needs the top 25. Check all plausible recordings before
  // ranking again, or the first unchecked cover could become the winner.
  const candidates=matchTracks(query,tracks,{suggest:true,limit:100});
  if (candidates.length) {
    await enrich(candidates);
    if (matchTracks(query,tracks,{suggest:true}).length) return tracks;
  }

  // A kana title can produce only loose keyword hits or a cover that is
  // identified as such only by song/detail. A quoted search can have a
  // different ranking. Verify the results against the original request.
  if (!supplemented && !request.artist && words.length===1 &&
      /[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(request.keyword)) {
    const page=await search('「'+request.keyword+'」',1,50);
    const seen=new Set(songs.map(song=>song?.id));
    const additional=webTracks(page.result?.songs ?? [],options).filter(t=>!seen.has(Number(t.id)));
    tracks.push(...additional);
    const hits=matchTracks(query,additional,{suggest:true,limit:100});
    if (hits.length) {
      await enrich(hits);
      if (selectionMatches(query,tracks).length) return tracks;
    }
  }

  const text=normalize(request.keyword);
  const hint=artistHint(text,songs) || splitHint(query,tracks)?.artist ||
    (!request.quoted && !tracks.length && text.match(/\s(\S+)$/u)?.[1]);
  if (!hint) return tracks;
  const found = (await search(hint,100,10)).result?.artists;
  if (!Array.isArray(found)) return tracks;
  const matches=found.filter(a=>Number.isSafeInteger(a?.id) && a.id>0 &&
    [a.name,...aliases(a)].flatMap(artistNames).some(n=>sameName(n,hint)));
  // Names can collide. Only attach a confirmed alias to a matching artist
  // ID, never to another upload credited to the same text.
  const credits=s=>s?.artists ?? s?.ar ?? [];
  const credited=(s,id)=>Array.isArray(credits(s)) && credits(s).some(a=>a?.id===id);
  let artist=matches.find(a=>songs.some(s=>credited(s,a.id))) || matches[0];
  if (!artist && Number.isSafeInteger(found[0]?.id) && found[0].id>0 &&
      songs.some(s=>credited(s,found[0].id))) {
    artist=await profileAlias(found[0],hint,get);
  }
  if (!artist) return tracks;
  if (songs.some(s=>credited(s,artist.id))) {
    const linked=webTracks(songs,options,artist);
    const confirmed=matchTracks(query,linked,{limit:100});
    if (confirmed.length) {
      tracks=linked;
      await enrich(confirmed);
      if (matchTracks(query,tracks).length) return tracks;
    }
  }
  const top=(await get('artist/top/song',{id:artist.id})).songs;
  const verified=Array.isArray(top) ? top.filter(s=>credited(s,artist.id)) : top;
  const extra=matchTracks(query,webTracks(verified,options,artist));
  return [...extra,...tracks.filter(t=>!extra.some(e=>e.id===t.id))];
}

async function qqPage(key, keyword, page, fetchImpl, signal) {
  signal?.throwIfAborted();
  let res, body;
  try {
    res = await fetchImpl('https://a.y.qq.com/discover/search', {
      method:'POST', headers:{'Content-Type':'application/json', Authorization:'Bearer '+key}, redirect:'error', signal,
      body:JSON.stringify({params:{keyword,type:'0',page},comm:{skill_version:'0.0.3'}})
    });
    if (res.ok) body = await res.json();
  } catch {
    signal?.throwIfAborted();
    throw musicError('PROVIDER_UNAVAILABLE','暂时无法读取 QQ 音乐官方检索服务');
  }
  if (!res.ok) throw classifySearchError(res.status, '');
  const code = Number(body?.ret ?? 0) || Number(body?.sub_ret ?? 0);
  if (code || !Array.isArray(body?.songs)) throw classifySearchError(code, String(body?.msg ?? ''));
  const tracks = [];
  for (const song of body.songs) {
    if (!song || typeof song !== 'object') continue;
    try {
      // The published search contract supplies MID, title, singer and an optional H5 link.
      tracks.push(trackFromInput('qqmusic',{id:song.songMid,title:song.songName,artist:song.singerName,
        url:song.songH5Url || undefined}));
    } catch (err) { if (err.code !== 'INVALID_INPUT') throw err; }
  }
  if (body.songs.length && !tracks.length) throw musicError('PROVIDER_UNAVAILABLE','QQ 音乐返回的记录缺少可核对的单曲 MID、歌名或歌手');
  return {tracks,hasMore:body.hasMore===true};
}

function qqTitle(request, tracks) {
  if (request.title) return request.artist ? request.title : undefined;
  const words=request.keyword.split(' ');
  if (words.length<2) return;
  // splitHint compares normalized names. Send the original spelling to QQ.
  const hint=splitHint(request.keyword,tracks);
  if (!hint) {
    const eastAsian=/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
    const boundary=words.findIndex(word=>eastAsian.test(word)!==eastAsian.test(words[0]));
    return boundary>0 ? words.slice(0,boundary).join(' ') : words[0];
  }
  const count=hint.name.split(' ').length;
  return (hint.reversed ? words.slice(-count) : words.slice(0,count)).join(' ');
}

async function qqSearch(key, query, fetchImpl, signal) {
  const request=songQuery(query);
  if (request.id) throw musicError('CATALOG_MISS','单曲 ID 仅用于网易云网页查歌，QQ 音乐请填写歌名或歌名和歌手',409);
  const found=new Map();
  let keyword=request.keyword, page=0, paged=false, fallback;
  // One extra page across both keywords and at most one title-only retry.
  // Always check the combined results against the original title and artist.
  for (;;) {
    let reply;
    try {
      reply=await qqPage(key,keyword,page,fetchImpl,signal);
    } catch (error) {
      if (fallback && error.code==='PROVIDER_UNAVAILABLE') return fallback;
      throw error;
    }
    for (const t of reply.tracks) if (!found.has(t.id)) found.set(t.id,t);
    const results=[...found.values()];
    const [best]=selectionMatches(query,results);
    const collision=!request.title && request.keyword.includes(' ') && sameName(request.keyword,best?.title);
    if (best && !best.corrected && !best.needsChoice && !collision) return results;
    if (best) fallback=results;
    if (reply.hasMore && !paged) {
      paged=true;
      page=1;
      continue;
    }
    const title=keyword===request.keyword && qqTitle(request,results);
    if (!title || title===keyword) return results;
    keyword=title;
    page=0;
  }
}

function trackFromIndex(provider, item) {
  if (typeof item?.title !== 'string') return;
  let id;
  try { id = idFromUrl(provider, item.url); } catch { return; }
  // Only index titles that name both the track and the artist in the site's own title format.
  const m = provider === 'qqmusic' ? /^(.+?)\s+-\s+(.+?)\s+-\s*QQ\s*音乐(?:$|[\s\-－–—])/u.exec(item.title)
    : /^(.+?)\s+-\s+(.+?)\s+-\s*单曲\s*-\s*网易云音乐/u.exec(item.title);
  if (!m || m[1].includes(' - ') || m[2].includes(' - ')) return;
  try { return trackFromInput(provider, {id, title:m[1], artist:m[2]}); } catch { return; }
}

async function indexSearch(provider, key, query, fetchImpl, signal) {
  const url = new URL('https://api.search.brave.com/res/v1/web/search');
  const host = provider === 'netease' ? 'music.163.com' : 'y.qq.com';
  url.search = new URLSearchParams({q:query + ' site:' + host, count:'15', text_decorations:'false', search_lang:'zh-hans'});
  let res, body;
  try {
    res = await fetchImpl(url, {headers:{Accept:'application/json','X-Subscription-Token':key},
      redirect:'error', signal});
    if (res.ok) body = await res.json();
  } catch {
    signal?.throwIfAborted();
    throw musicError('PROVIDER_UNAVAILABLE', '暂时无法读取公开歌曲索引，请检查网络');
  }
  if (!res.ok) throw classifySearchError(res.status, '');
  const results = body?.web?.results ?? (body?.type === 'search' && !body.web ? [] : null);
  if (!Array.isArray(results)) throw musicError('PROVIDER_UNAVAILABLE', '公开歌曲索引未返回有效的搜索结果');
  return results.map(item => trackFromIndex(provider, item)).filter(Boolean);
}

export function catalogSource(provider, env) {
  if (provider === 'netease' && env.BILISONGBOX_NETEASE_WEB === '1' && env.BILISONGBOX_PLAYER !== 'desktop') return 'netease-web';
  if (provider === 'netease' && env.BILISONGBOX_NCM_CLI) return 'netease-cli';
  if (provider === 'qqmusic' && env.BILISONGBOX_QQ_API_KEY) return 'qq-api';
  return env.BILISONGBOX_BRAVE_SEARCH_KEY ? 'web-index' : 'local';
}

function remoteSearch(source, provider, keyword, options, signal) {
  const {env, fetchImpl} = options;
  // A half-width query can return unrelated records before local matching
  // ever sees the song. Keep case, punctuation and the original queue text.
  keyword = keyword.replace(/[\u3000\uff61-\uff9f]+/gu,s=>s.normalize('NFKC')).normalize('NFC');
  if (source === 'netease-web') return webSearch(options, keyword, signal);
  if (source === 'netease-cli') return officialSearch(options, keyword, signal);
  if (source === 'qq-api') return qqSearch(env.BILISONGBOX_QQ_API_KEY, keyword, fetchImpl, signal);
  keyword=songQuery(keyword).keyword;
  if (source === 'web-index') return indexSearch(provider, env.BILISONGBOX_BRAVE_SEARCH_KEY, keyword, fetchImpl, signal);
  return [];
}

export async function checkCatalog(provider, query, local, options, signal) {
  signal?.throwIfAborted();
  const keyword = textField(query, 180, '歌曲关键词', true);
  const source = catalogSource(provider, options.env);
  const localCount = localMatches(songQuery(keyword).keyword, local).length;
  const result = {source, count:0, matched:0, localCount, authorized:null, searchVerified:false};
  if (source === 'local') {
    return {...result, status:localCount ? 'local_only' : 'not_configured',
      detail:localCount ? '本机登记的曲目有匹配。连接在线目录后可自动搜索其他歌曲' : '尚未连接在线目录。完成一次平台授权后即可按歌名搜索'};
  }
  try {
    const remote = await remoteSearch(source, provider, keyword, options, signal);
    const count = new Set(remote.map(track => track.id)).size;
    const matches = selectionMatches(query, remote);
    if (matches[0]?.needsChoice) {
      const examples=matches.slice(0,3).map(t=>'「'+t.title+'」 · '+t.artist).join('、');
      return {...result,status:'ready',count,searchVerified:true,
        authorized:source==='netease-cli'||source==='qq-api'?true:null,
        detail:'找到相近结果 '+examples+'。请核对歌名和歌手，点歌时可在队列确认。'};
    }
    const matched = provider==='qqmusic' ? matchTracks(query, remote,{suggest:true}).length : matches.length;
    const best = matches[0];
    const selection = best ? '。首选「'+best.title+'」 · '+best.artist+
      (options.builtin ? '' : best.clientOnly ? '，播放权限由桌面客户端核对' : best.playable===false ? '，目录受限，可启用客户端点播' : '') :
      matched ? '。只有其他版本，请指定版本后再点歌' : '';
    return {...result, status:count ? 'ready' : 'no_results', count, matched,
      ...(options.builtin && best && {best:{id:best.id,title:best.title,artist:best.artist,...(best.durationMs && {durationMs:best.durationMs})}}),
      authorized:source === 'web-index' || source === 'netease-web' ? null : true, searchVerified:true,
      detail:count ? '在线检索返回 ' + count + ' 首，符合点歌歌名和歌手的有 ' + matched + ' 首' + selection
        : '在线检索已接通。这次查询没有返回可识别的单曲，可以换一个歌名'};
  } catch (err) {
    signal?.throwIfAborted();
    const status = {LOGIN_REQUIRED:'login_required', RATE_LIMIT:'rate_limited'}[err.code] || 'unavailable';
    return {...result, status, authorized:status === 'login_required' && source !== 'web-index' && source !== 'netease-web' ? false : null,
      detail:err.status ? err.message : '暂时无法读取音乐检索服务'};
  }
}

export async function searchCatalog(provider, query, local, options, signal) {
  signal?.throwIfAborted();
  const keyword = textField(query, 180, '歌曲关键词', true);
  const known = localMatches(songQuery(keyword).keyword, local);
  const source = catalogSource(provider, options.env);
  let remote = [];
  try {
    remote = await remoteSearch(source, provider, keyword, options, signal);
  } catch (err) {
    signal?.throwIfAborted();
    if (!known.length) throw err;
  }
  const tracks = new Map(known.map(t => [t.id, {...t, registered:true}]));
  for (const t of remote) {
    // Keep curated version/album metadata while honoring an explicit platform restriction.
    tracks.set(t.id, {...t, ...tracks.get(t.id), ...(t.playable === false ? {playable:false} : {})});
  }
  if (tracks.size || source !== 'local') return [...tracks.values()];
  throw Object.assign(musicError('CATALOG_MISS', '尚未连接在线目录。可连接后重新检索，或登记这首歌的官方链接', 409),
    {searchUrl:searchLink(provider, keyword)});
}
