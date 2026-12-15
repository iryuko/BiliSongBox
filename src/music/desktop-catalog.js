import { matchTracks, normalize } from '../core/commands.js';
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
  return tracks.filter(track => {
    const full = normalize([track.title, track.artist, track.album, track.version].filter(Boolean).join(' '));
    return words.length && words.every(word => full.includes(word));
  });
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
  const records = await ncmSongs(options,query,signal);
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

function ncmTracks(records,options) {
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
      if (clientOnly) track.clientOnly = true;
      if (restricted && options.builtin) track.catalogRestricted = true;
      if ([1,2,3].includes(r.originCoverType)) track.originCoverType = r.originCoverType;
      tracks.push(track);
    } catch (e) { if (e.code !== 'INVALID_INPUT') throw e; }
  }
  return tracks;
}

async function artistMatch(options,query,records,signal) {
  const text = normalize(query);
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
  if (!response.ok || body?.code !== 200) throw classifySearchError(response.ok ? body?.code : response.status,'');
  return body;
}

function webTracks(songs,options) {
  if (!Array.isArray(songs)) throw musicError('PROVIDER_UNAVAILABLE','网易云网页未返回歌曲列表');
  return ncmTracks(songs.slice(0,100).map(r=>({
    originalId:r?.id, name:r?.name, duration:r?.duration ?? r?.dt,
    artists:r?.artists ?? r?.ar, album:r?.album ?? r?.al, originCoverType:r?.originCoverType
  })),options);
}

function artistHint(text,records) {
  for (const record of records) {
    const name = normalize(record?.name);
    const hint = name.match(/[(【](?:翻自|原唱|cover)\s*[:：]?\s*([^)】]{1,60})[)】]/iu)?.[1]?.trim();
    if (hint && (text===name.split(/[(【]/u)[0].trim() || text.endsWith(' '+hint) || text.startsWith(hint+' ')))
      return hint;
  }
}

async function webSearch(options,query,signal) {
  const get = (route, params)=>neteaseWebGet(route,params,options.fetchImpl,signal);
  const search = (s,type,limit)=>get('search/get/web',{s,type,limit,offset:0});
  const {result} = await search(query,1,50);
  const songs = result?.songs ?? (result?.songCount===0 ? [] : null);
  const tracks = webTracks(songs,options);
  // The search page often omits the cover flag. Enrich just the plausible
  // recordings in one request, preserving the platform's tie-breaking order.
  const candidates = matchTracks(query,tracks);
  if (candidates.length) {
    const ids = candidates.map(t=>Number(t.id));
    try {
      const details = webTracks((await get('song/detail',{ids:JSON.stringify(ids)})).songs,options);
      for (const track of tracks) {
        const detail = details.find(d=>d.id===track.id && d.title===track.title && d.artist===track.artist);
        if (detail?.originCoverType) track.originCoverType = detail.originCoverType;
      }
    } catch (err) {
      signal?.throwIfAborted();
      if (err.code==='RATE_LIMIT') throw err;
    }
    if (matchTracks(query,tracks).length) return tracks;
  }
  const text = normalize(query);
  const names = tracks.flatMap(t=>t.artist.split(' / ')).map(normalize);
  let hint = names.filter(n=>text.endsWith(' '+n) || text.startsWith(n+' '))
    .sort((a,b)=>b.length-a.length)[0] || artistHint(text,songs);
  // The caller folds "title - artist" to "title artist". If song search
  // returned nothing, try the final word as a hint. It still needs to pass
  // both an exact artist lookup and the original full-query match below.
  const title = tracks.map(t=>normalize(t.title)).filter(n=>text.startsWith(n+' '))
    .sort((a,b)=>b.length-a.length)[0];
  if (!hint && title) hint = text.slice(title.length+1);
  if (!hint && !tracks.length) hint = text.match(/\s(\S+)$/u)?.[1];
  if (!hint) return tracks;
  const found = (await search(hint,100,10)).result?.artists;
  const artist = Array.isArray(found) && found.find(a=>normalize(a?.name)===hint && Number.isSafeInteger(a.id) && a.id>0);
  if (!artist) return tracks;
  const top = webTracks((await get('artist/top/song',{id:artist.id})).songs,options);
  const extra = matchTracks(query,top.filter(t=>t.artist.split(' / ').some(a=>normalize(a)===hint)));
  return [...extra,...tracks.filter(t=>!extra.some(e=>e.id===t.id))];
}

async function qqSearch(key, query, fetchImpl, signal) {
  let res, body;
  try {
    res = await fetchImpl('https://a.y.qq.com/discover/search', {
      method:'POST', headers:{'Content-Type':'application/json', Authorization:'Bearer '+key}, redirect:'error', signal,
      body:JSON.stringify({params:{keyword:query,type:'0',page:0},comm:{skill_version:'0.0.3'}})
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
  for (const song of body.songs.slice(0, 25)) {
    if (!song || typeof song !== 'object') continue;
    try {
      // The published search contract supplies MID, title, singer and an optional H5 link.
      tracks.push(trackFromInput('qqmusic',{id:song.songMid,title:song.songName,artist:song.singerName,
        url:song.songH5Url || undefined}));
    } catch (err) { if (err.code !== 'INVALID_INPUT') throw err; }
  }
  if (body.songs.length && !tracks.length) throw musicError('PROVIDER_UNAVAILABLE','QQ 音乐返回的记录缺少可核对的单曲 MID、歌名或歌手');
  return tracks;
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
  if (source === 'netease-web') return webSearch(options, keyword, signal);
  if (source === 'netease-cli') return officialSearch(options, keyword, signal);
  if (source === 'qq-api') return qqSearch(env.BILISONGBOX_QQ_API_KEY, keyword, fetchImpl, signal);
  if (source === 'web-index') return indexSearch(provider, env.BILISONGBOX_BRAVE_SEARCH_KEY, keyword, fetchImpl, signal);
  return [];
}

export async function checkCatalog(provider, query, local, options, signal) {
  signal?.throwIfAborted();
  const keyword = textField(query, 180, '歌曲关键词', true).replace(/\s+-\s+/gu, ' ');
  const source = catalogSource(provider, options.env);
  const localCount = localMatches(keyword, local).length;
  const result = {source, count:0, matched:0, localCount, authorized:null, searchVerified:false};
  if (source === 'local') {
    return {...result, status:localCount ? 'local_only' : 'not_configured',
      detail:localCount ? '本机登记的曲目有匹配。连接在线目录后可自动搜索其他歌曲' : '尚未连接在线目录。完成一次平台授权后即可按歌名搜索'};
  }
  try {
    const remote = await remoteSearch(source, provider, keyword, options, signal);
    const count = new Set(remote.map(track => track.id)).size;
    const matches = matchTracks(query, remote);
    const matched = matches.length;
    const best = matches[0];
    const selection = best ? '。首选「'+best.title+'」 · '+best.artist+
      (options.builtin ? '' : best.clientOnly ? '，播放权限由桌面客户端核对' : best.playable===false ? '，目录受限，可启用客户端点播' : '') : '';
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
  const known = localMatches(keyword, local);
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
