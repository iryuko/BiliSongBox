import express from 'express';
import { WebSocketServer, WebSocket } from 'ws';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import metadata from '../package.json' with { type: 'json' };
import { QueueEngine, problem } from './core/queue.js';
import { songQuery } from './core/commands.js';
import { createBroadcast } from './music/broadcast.js';
import { LocalPlayer } from './music/local.js';
import { createArtwork } from './music/artwork.js';
import { createLibrary } from './music/library.js';
import { NeteaseBrowser } from './music/netease-browser.js';
import { randomRule } from './music/random.js';
import { builtinProviders, sendAudio } from './music/builtin.js';
import { checkCatalog } from './music/desktop-catalog.js';
import { SourceManager } from './sources.js';
import { Connections, inputSettings, omitLiveRoomEnvironment } from './connections.js';
import { BrowserRoom } from './browser-room.js';
import { pickLogFile } from './log-file-picker.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const web = path.join(root, 'web');
const loopback = (host) => /^(127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i.test(host || '');
const summary = (row) =>
  row && {
    seq: row.seq,
    title: row.title || row.query,
    artist: row.artist,
    provider: row.track?.audioProvider || row.provider,
    requestedBy: row.requestedBy,
    status: row.status,
  };
function requireString(value, label, max = 180) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max)
    throw problem('请填写有效的' + label, 400);
  return value.trim();
}

export async function createSongBox(options = {}) {
  const env = { ...(options.env || process.env) };
  const profile = options.profile || env.BILISONGBOX_PROFILE || 'live';
  if (!['live', 'test'].includes(profile)) throw problem('未知工作区', 400);
  if (profile === 'test' && !options.env) omitLiveRoomEnvironment(env);
  const base = path.resolve(options.dataDir || env.BILISONGBOX_DATA_DIR || path.join(root, 'data'));
  const dataDir = path.join(base, profile);
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const guard = new DatabaseSync(path.join(dataDir, 'instance.sqlite'));
  try {
    guard.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE');
  } catch {
    guard.close();
    throw new Error('另一个点歌机实例正在使用此数据目录');
  }
  let engine;
  try {
    const builtin = !options.desktopProviders && env.BILISONGBOX_PLAYER !== 'desktop';
    const local = new LocalPlayer({ musicDir: options.musicDir || env.BILISONGBOX_MUSIC_DIR, builtin });
    const neteaseBrowser = builtin && profile==='live' ? new NeteaseBrowser() : null;
    const config = {dataDir,env,neteaseBrowser,qqLookup:options.qqLookup,...(options.runFile && {runFile:options.runFile}),
      ...(options.fetchImpl && {fetchImpl:options.fetchImpl})};
    const desktop = options.desktopProviders ?? (profile === 'test' ? [] : builtin ?
      builtinProviders(config,local) : (await import('./music/desktop.js')).createDesktopProviders(config));
    const providers = [local, ...desktop];
    engine = new QueueEngine({
      dbPath: path.join(dataDir, 'queue.sqlite'),
      providers, builtin,
      intervalMs: options.intervalMs || 500,
    });
    if (!engine.settings.roomId && env.BILI_ROOM_ID)
      engine.setSettings({ roomId: String(env.BILI_ROOM_ID) });
    return makeService({ engine, local, providers, options, guard, profile, env, neteaseBrowser, dataDir });
  } catch (err) {
    if (engine) await engine.close();
    guard.close();
    throw err;
  }
}

function makeService({ engine, local, providers, options, guard, profile, env, neteaseBrowser, dataDir }) {
  const app = express();
  const server = createServer(app);
  const ws = new WebSocketServer({ noServer: true, maxPayload: 2048 });
  const session = randomBytes(32).toString('hex');
  let cookieName;
  const hasSession = (req) =>
    String(req.headers.cookie || '')
      .split(/;\s*/)
      .includes(cookieName + '=' + session);
  const trusted = (req) =>
    loopback(req.headers.host) &&
    (!req.headers.origin || req.headers.origin === 'http://' + req.headers.host);
  let revision = 0,
    closed = false;
  function changed() {
    revision++;
    for (const peer of ws.clients)
      if (peer.readyState === WebSocket.OPEN) {
        if (peer.bufferedAmount > 65536) peer.terminate();
        else peer.send(JSON.stringify({ revision }));
      }
  }
  const sources = new SourceManager({ engine, env, onChange: changed, makeAdapter: options.makeAdapter });
  const connections = new Connections(engine, env);
  // Apply the launcher default after loading saved connection overrides.
  if (options.preferWeb && neteaseBrowser && env.BILISONGBOX_NETEASE_WEB===undefined &&
      env.BILISONGBOX_NCM_CLI===undefined && !env.BILISONGBOX_BRAVE_SEARCH_KEY)
    env.BILISONGBOX_NETEASE_WEB='1';
  const broadcast = engine.builtin ? createBroadcast(local,engine.store) : null;
  const artwork = createArtwork({local, current: () => engine.store.head(), fetchImpl:options.fetchImpl});
  const library = createLibrary({dataDir,local,engine});
  const browserRoom = new BrowserRoom({engine, coverage: (room) => sources.coverage(room), onChange: changed});
  // A fresh installation still honours opacity in existing scene URLs.
  // Once saved, the host's value applies to every scene on this profile.
  let overlayOpacity = engine.store.setting('overlayOpacity',null);
  const overlayPage = readFileSync(path.join(web,'overlay.html'),'utf8');
  engine.onChange = changed;
  const health = new Map();
  const probing = new Map();
  const connectionTests = new Map();
  const latestConnectionCheck = new Map();
  let pendingQQ, verifiedQQ=false;
  function clearConnectionCheck(id) {
    latestConnectionCheck.delete(id);
    connectionTests.delete(id);
  }
  const operations = new Map();
  const selectProvider = (id) => {
    const found = engine.providers.get(id);
    if (!found) throw problem('未配置这个平台', 404);
    return found;
  };
  function probeProvider(p, force = false) {
    if (closed) return;
    if (!force && probing.has(p.id)) return probing.get(p.id);
    const signal = AbortSignal.timeout(3500);
    let cancel;
    const timed = new Promise((_, reject) => {
      cancel = () => reject(new Error('能力检测超时'));
      signal.addEventListener('abort', cancel, { once: true });
    });
    const task = Promise.race([Promise.resolve().then(() => p.probe({ signal })), timed])
      .then((info) => { if (probing.get(p.id) === task) health.set(p.id, info); })
      .catch(() => { if (probing.get(p.id) === task) health.set(p.id, { available: false, detail: '客户端检测暂时不可用' }); })
      .finally(() => {
        signal.removeEventListener('abort', cancel);
        if (probing.get(p.id) === task) probing.delete(p.id);
      });
    probing.set(p.id, task);
    return task;
  }
  function providerView(p) {
    const info = health.get(p.id) || {};
    return {
      id: p.id,
      label: p.label,
      available: p === local ? local.live() : !!info.available,
      detail:
        p === local
          ? local.live()
            ? '本机播放页已接通'
            : '等待启用本机播放'
          : info.detail || '正在检查客户端',
      searchInBackground: info.searchInBackground ?? !!p.searchInBackground,
      manual: !!p.addTrack,
      nativeDispatch: !!info.nativeDispatch,
      nativeObservation: !!info.nativeObservation,
      catalogCount: info.catalogCount,
      ...(p.id==='qqmusic' && {keyVerified:verifiedQQ}),
      catalogSource: info.catalogSource, cliDetected: info.cliDetected, clientDetected: info.clientDetected,
      profileCredentialsConfigured: info.profileCredentialsConfigured, credentialAppId: info.credentialAppId,
      credentialsPending: info.credentialsPending,
      dispatchEnabled: info.dispatchEnabled, observationEnabled: info.observationEnabled,
      playbackConfirmed: info.playbackConfirmed,
      test: connectionTests.get(p.id) || null,
    };
  }
  function state() {
    const queue = engine.rows();
    const current = queue.find((row) => ['starting', 'playing'].includes(row.status)) || null;
    const pending = current && engine.providers.get(current.provider)?.pending?.();
    return {
      profile,
      version:metadata.version,
      revision,
      settings: publicSettings(),
      gifts: engine.gifts.view(),
      random: engine.randomSettings(),
      source: sources.view(),
      browser: browserRoom.view(),
      extensionDirectory: path.join(root,'browser-extension'),
      connections: connections.view(),
      music: {
        builtin:engine.builtin,
        neteaseBrowser:!!neteaseBrowser?.peer,
        defaultProvider: engine.settings.defaultProvider,
        orderSaved: !!engine.settings.orderSaved,
        searchOrder: engine.searchOrder(),
        providers: providers.map(providerView),
        localTracks: local.listTracks(),
      },
      queue,
      recent: engine.recent(),
      historyCleanup: engine.store.historyCleanup,
      overlayOpacity,
      playing: current ? {...current, coverUrl:artwork.url(current)} : null,
      paused: engine.paused,
      pauseReason: engine.pauseReason,
      desktopTarget: pending
        ? {
            ...pending,
            provider: current.provider,
            ...(pending.attemptId !== current.attemptId
              ? {
                  orphan: true,
                  manual: true,
                  detail: '原客户端仍有上一项播放，请先确认它已停声或结束，再恢复派歌。',
                }
              : {}),
          }
        : null,
    };
  }
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    if (!loopback(req.headers.host)) return res.status(403).json({ error: '仅接受本机地址' });
    res.set({
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy':
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self' data: blob:; connect-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'self'",
    });
    next();
  });
  app.get(['/', '/assets/index.html'], (_req, res) => res.redirect(302, '/console'));
  app.get('/console', (req, res) => {
    res.cookie(cookieName, session, { httpOnly: true, sameSite: 'strict', path: '/' });
    res.sendFile(path.join(root, 'src', 'console.html'));
  });
  if (broadcast) app.get('/audio', (_req,res)=>res.sendFile(path.join(web,'audio.html')));
  app.get('/overlay', (req,res) => {
    // Set the first frame too, so the background cannot flash on reload.
    const {opacity} = req.query;
    const raw = Array.isArray(opacity) ? opacity[0] : opacity;
    const value = Number(raw?.trim() || 100);
    const percent = overlayOpacity ?? (Number.isInteger(value) && value>=0 && value<=100 ? value : 100);
    res.type('html').send(overlayPage.replace('<!--initial-opacity-->',`<style>.overlay-card{--background-opacity:${percent/100}}</style>`));
  });
  app.use('/assets', express.static(web, { index: false, dotfiles: 'deny' }));
  app.get('/api/v1/health', (req, res) =>
    res.json({ application: 'BiliSongBox', alive: true, version: metadata.version, profile }),
  );
  app.get('/api/v1/artwork/:key', artwork.serve);
  app.get('/api/v1/display', (req, res) => {
    const rows = engine.rows();
    const now = rows.find((r) => ['starting', 'playing'].includes(r.status));
    const output = now && (engine.builtin || now.provider === 'local'
      ? local.snapshotValue : engine.providers.get(now.provider)?.pending?.());
    const sample = now?.attemptId && output?.attemptId === now.attemptId ? output : null;
    const rule = engine.gifts.publicView();
    res.json({
      overlayOpacity,
      ...(rule.mode === 'free' ? {} : {giftRule:{
        mode:rule.mode, price:rule.price,
        available:rule.verified && sources.view().channels.openlive.status === 'connected',
        giftReceived:rule.giftReceived,
      }}),
      playing: now ? {
        ...summary(now), coverUrl:artwork.url(now),
        positionMs:Math.max(0, sample?.positionMs ?? now.positionMs ?? 0),
        durationMs:sample?.durationMs || now.track?.durationMs || 0,
        paused:sample?.state === 'paused', estimated:!!sample?.estimated,
      } : null,
      queue: rows
        .filter((r) => r !== now)
        .map(summary),
      revision,
    });
  });
  app.post('/api/v1/browser/events', express.json({limit:'32kb',strict:true}), (req,res) => {
    const origin = req.headers.origin;
    if (!req.is('application/json') || (origin && !/^chrome-extension:\/\/[a-p]{32}$/u.test(origin)))
      throw problem('仅接收已配对浏览器扩展的消息',403);
    res.json(browserRoom.receive(req.get('Authorization') || '',req.body));
  });
  app.use((req, res, next) => {
    if (!hasSession(req) || !trusted(req) || req.headers['sec-fetch-site'] === 'cross-site')
      return res.status(403).json({ error: '请从本机控制台操作' });
    if (
      req.method !== 'GET' &&
      req.method !== 'HEAD' &&
      (req.get('X-Songbox-Request') !== '1' || (!req.is('application/json') &&
       !(req.method === 'POST' && req.path === '/api/v1/library/import' && req.is('application/octet-stream'))))
    ) {
      return res.status(403).json({ error: '需要控制台 JSON 请求' });
    }
    next();
  });
  app.use(express.json({ limit: '32kb', strict: true }));
  app.get('/media/stream/:attemptId',(req,res)=>sendAudio(req,res,local,options.fetchImpl));
  app.get('/media/:id', (req, res) => {
    const file = local.mediaPath(req.params.id);
    if (!file) throw problem('音频文件不存在', 404);
    res.sendFile(file);
  });
  app.get('/api/v1/state', (req, res) => res.json(state()));
  app.post('/api/v1/overlay/opacity', (req,res) => {
    const {opacity} = req.body;
    if (!Number.isInteger(opacity) || opacity<0 || opacity>100)
      throw problem('歌单背景不透明度应为 0 到 100 的整数',400);
    if (opacity!==overlayOpacity) {
      engine.store.setSetting('overlayOpacity',opacity);
      overlayOpacity=opacity;
      changed();
    }
    res.json({overlayOpacity});
  });
  app.post('/api/v1/library/import', async (req,res) => {
    const result = await library.upload(req);
    if (!result.duplicate) changed();
    res.status(result.duplicate ? 200 : 201).json(result);
  });
  app.post('/api/v1/library/remove', (req,res) => {
    library.remove(req.body.id);
    changed();
    res.json({ok:true});
  });
  app.post('/api/v1/library/refresh', (_req,res) => {
    library.refresh();
    changed();
    res.json({count:local.library.size});
  });
  for (const route of ['random','random/preview']) {
    app.post('/api/v1/'+route, async (req,res) => {
      const provider=engine.providers.get('netease')?.randomSongs;
      if (!provider) throw problem('随机点歌需要内置播放器',409);
      const rule=await randomRule(req.body,options.fetchImpl);
      const preview=await provider.preview(rule,engine.rows(),engine.randomHistory(rule));
      if (route==='random') {
        engine.store.setSetting('randomSongs',rule);
        changed();
      }
      res.json(rule.source==='playlist'?{...preview,playlistId:rule.playlistId}:preview);
    });
  }
  app.get('/api/v1/gifts/accounts', (req,res) => {
    const {q='', filter='all', page='1'} = req.query;
    if (typeof q !== 'string' || q.length > 80 || !['all','unlocked','locked'].includes(filter) ||
        typeof page !== 'string' || !/^[1-9]\d{0,7}$/.test(page)) throw problem('观众查询参数无效',400);
    res.json(engine.gifts.accountPage({q,filter,page}));
  });
  app.post('/api/v1/gifts', (req,res) => {
    const {giftMode,giftPrice,perUserLimit = engine.settings.perUserLimit} = req.body;
    engine.setSettings({giftMode,giftPrice,perUserLimit});
    res.json({gifts:engine.gifts.view()});
  });
  app.get('/api/v1/music/providers', (req, res) => res.json({ providers: providers.map(providerView) }));
  app.get('/api/v1/music/search', async (req, res) => {
    const query = requireString(req.query.q, '歌名');
    if (req.query.provider) {
      const p = selectProvider(req.query.provider);
      if (!p.searchInBackground && engine.store.head()) throw problem('该客户端只在队首检索');
      return res.json({tracks:await p.search(songQuery(query).keyword, {signal:AbortSignal.timeout(8000),originalQuery:query})});
    }
    let issue, fallback;
    for (const id of engine.searchOrder()) {
      const p = selectProvider(id);
      try {
        if (!p.searchInBackground && engine.store.head()) throw problem('该客户端只在队首检索');
        if (engine.blocked(id)) throw problem(engine.holds.get(id).reason);
        const tracks = await engine.searchMatches(p, query, engine.lifetime.signal, true);
        if (tracks[0]?.needsChoice) {
          if (!fallback?.tracks[0].needsChoice) fallback={provider:id,tracks};
        } else if (tracks[0]?.corrected) fallback ??= {provider:id,tracks};
        else if (tracks.length) return res.json({provider:id, tracks});
      } catch (err) {
        if (!['CATALOG_MISS','TRACK_NOT_FOUND','UNPLAYABLE'].includes(err.code)) issue ??= err;
      }
    }
    if (fallback) return res.json(fallback);
    if (issue) throw issue;
    res.json({tracks:[]});
  });
  app.post('/api/v1/music/:provider/output', async (req,res) => {
    const p = selectProvider(req.params.provider);
    if (!p.output) throw problem('仅音乐客户端支持此检测',400);
    res.json(await p.output());
  });
  app.get('/api/v1/music/:provider/catalog', (req, res) => {
    const p = selectProvider(req.params.provider);
    res.json({ tracks: p.listTracks?.() || [] });
  });
  app.get('/api/v1/music/:provider/search-link', (req, res) => {
    const p = selectProvider(req.params.provider);
    if (!p.searchUrl) throw problem('该平台没有外部搜索入口', 400);
    res.json({ url: p.searchUrl(requireString(req.query.q, '歌名')) });
  });
  app.post('/api/v1/music/:provider/catalog', async (req, res) => {
    const p = selectProvider(req.params.provider);
    if (!p.addTrack) throw problem('该曲库由本地音乐目录管理', 400);
    const track = await p.addTrack(req.body);
    changed();
    res.json({ track });
  });
  app.post('/api/v1/music/:provider/report', async (req, res) => {
    const p = selectProvider(req.params.provider);
    const row = engine.store.head();
    if (!p.report || !row?.attemptId || row.provider !== p.id) throw problem('当前播放尝试已改变');
    const orphan = row.attemptId !== req.body.attemptId;
    if (orphan) {
      const previous = p.pending?.();
      if (
        !previous ||
        previous.attemptId !== req.body.attemptId ||
        previous.trackId !== req.body.trackId ||
        !['paused', 'idle', 'ended'].includes(req.body.state)
      )
        throw problem('当前播放尝试已改变');
    } else if (row.track?.id !== req.body.trackId) throw problem('当前曲目已改变');
    await p.report(req.body);
    if (orphan && req.body.state !== 'ended')
      await p.stop({ attemptId: req.body.attemptId, signal: AbortSignal.timeout(5000) });
    engine.changed();
    res.json({ ok: true });
  });
  app.get('/api/v1/music/playback', (req, res) =>
    res.json({ playing: state().playing, desktopTarget: state().desktopTarget }),
  );
  app.post('/api/v1/queue', (req, res) => {
    const input = requireString(req.body.query, '歌名');
    const id = requireString(req.body.requestId, '请求编号', 128);
    const provider = req.body.provider ? selectProvider(req.body.provider).id : undefined;
    const trackId = req.body.trackId === undefined ? undefined : requireString(req.body.trackId,'曲库编号',128);
    if (trackId && (!provider || req.body.literal !== true)) throw problem('缺少曲库来源或歌名',400);
    const result = engine.accept(
      {
        id,
        text: /^点歌\s+\S/u.test(input) ? input : '点歌 ' + input,
        roomId: 'console',
        userId: 'host',
        username: '主播',
      },
      null,
      { manual: true, provider, trackId, literalQuery: req.body.literal === true ? input : undefined },
    );
    if (result.ignored) throw problem(result.reason, 400);
    res.status(result.duplicate ? 200 : 201).json(result);
  });
  for (const action of ['choose', 'cancel', 'retry','move'])
    app.post('/api/v1/queue/:seq/' + action, (req, res) => {
      const seq = Number(req.params.seq);
      if (!Number.isSafeInteger(seq) || seq <= 0) throw problem('排号无效', 400);
      if (action === 'move') return res.json(engine.move(seq,req.body));
      if (action === 'choose') engine.choose(seq, req.body.trackId);
      else if (action === 'cancel') engine.cancel(seq);
      else engine.retry(seq);
      res.json({ seq });
    });
  app.post('/api/v1/player/commands', async (req, res) => {
    const id = requireString(req.body.requestId, '请求编号', 128);
    const { action, expectedAttemptId } = req.body;
    if (!['skip', 'resume', 'pause'].includes(action)) throw problem('未知播放操作', 400);
    const stored = engine.store.db.prepare('SELECT result FROM commands WHERE id=?').get(id);
    if (stored) return res.json(JSON.parse(stored.result));
    if (!operations.has(id)) {
      const run = Promise.resolve()
        .then(async () => {
          if (action === 'skip') await engine.skip(expectedAttemptId);
          if (action === 'pause') engine.pause();
          if (action === 'resume') engine.resume();
          const result = { ok: true, action };
          engine.store.db
            .prepare('INSERT INTO commands(id,result) VALUES (?,?)')
            .run(id, JSON.stringify(result));
          return result;
        })
        .finally(() => operations.delete(id));
      operations.set(id, run);
    }
    res.json(await operations.get(id));
  });
  function publicSettings() {
    const {roomId, logPath, defaultProvider} = engine.settings;
    return {roomId, logPath, defaultProvider};
  }
  app.post('/api/v1/settings', async (req, res) => {
    const next = inputSettings(engine.settings, req.body, selectProvider);
    if (req.body.defaultProvider !== undefined) next.orderSaved = true;
    const previousRoom = engine.settings.roomId;
    engine.setSettings(next);
    if (pendingQQ && req.body.defaultProvider !== undefined) pendingQQ.orderChanged = true;
    if (previousRoom !== next.roomId) browserRoom.unpair();
    await sources.configure(next);
    res.json({ settings:publicSettings(), source:sources.view() });
  });
  app.post('/api/v1/browser/pair', (req,res) => res.json(browserRoom.pair()));
  app.post('/api/v1/browser/unpair', (req,res) => { browserRoom.unpair(); res.json({ok:true}); });
  let picking = false;
  app.post('/api/v1/source/log-file', async (req,res) => {
    if (picking) throw problem('文件选择窗口已打开');
    picking = true;
    try { res.json({path:await (options.pickLogFile || pickLogFile)()}); }
    finally { picking = false; }
  });
  app.post('/api/v1/connections/:group', async (req,res) => {
    const group = req.params.group === 'bilibili' ? 'openlive' : req.params.group;
    const provider = group === 'openlive' ? null : selectProvider(group);
    let body=req.body;
    const verify=group==='qqmusic' && body?.verifyKey===true;
    if (verify) {
      const saved=!Object.hasOwn(body,'apiKey');
      const input=saved ? env.BILISONGBOX_QQ_API_KEY : body.apiKey;
      const key=typeof input==='string' ? input.trim() : '';
      if (!/^[a-z0-9._~+/=-]{1,2048}$/iu.test(key) || body.clearApiKey)
        throw problem('请复制腾讯页面第 2 步的 API Key，不要复制安装命令或网址',400);
      const request=pendingQQ={orderChanged:false};
      const signal=AbortSignal.timeout(7000);
      // Verify in isolation. A failed or slow request must never replace
      // the active key, change the search order or start audio playback.
      const result=await checkCatalog('qqmusic','晴天',[],{
        env:{BILISONGBOX_QQ_API_KEY:key},fetchImpl:options.fetchImpl || fetch,
      },signal).catch(error=>{
        if (signal.aborted) throw problem('QQ 音乐验证超时，请稍后重试',504);
        throw error;
      });
      if (request!==pendingQQ) throw problem('QQ 音乐连接已更新，请检查最新状态');
      if (!result.authorized || !result.searchVerified) {
        if (result.status==='login_required') {
          if (saved) { verifiedQQ=false; changed(); }
          throw problem(saved ? '已保存的 Key 未通过腾讯验证，请重新连接 QQ 音乐'
            : '腾讯未认可这个 Key，请重新复制。未更改原有设置',422);
        }
        throw problem(result.detail,result.status==='rate_limited'?429:503);
      }
      body={...body};
      // A more recent choice wins even when the host explicitly selected auto.
      if (request.orderChanged && body.useAsDefault===true) body.useAsDefault=false;
      if (!saved) body.apiKey=key;
      delete body.verifyKey;
    }
    const next = inputSettings(engine.settings, group === 'openlive' ? body : {}, selectProvider);
    const previousRoom = engine.settings.roomId;
    const didChange = connections.save(group,body,next);
    if (group==='qqmusic') {
      pendingQQ=undefined;
      if (didChange || verify) verifiedQQ=verify;
      if (verify) engine.holds.delete(group);
    }
    if (previousRoom !== next.roomId) browserRoom.unpair();
    if (group==='netease' && !connections.view().netease.useWeb) neteaseBrowser?.disconnect();
    if (provider) {
      clearConnectionCheck(group);
      await probeProvider(provider,true);
    } else await sources.configure(next,didChange ? {force:'openlive'} : {});
    changed();
    res.json({settings:publicSettings(), connections:connections.view(),source:sources.view()});
  });
  app.post('/api/v1/connections/:group/test', async (req,res) => {
    const p = selectProvider(req.params.group);
    if (!p.testConnection) throw problem('此音源没有在线检索入口',400);
    const query = requireString(req.body.query || '晴天 周杰伦','测试曲名',180);
    const check = Symbol();
    latestConnectionCheck.set(p.id, check);
    const result = await p.testConnection(query,{signal:AbortSignal.timeout(10000)});
    if (latestConnectionCheck.get(p.id) !== check) throw problem('连接设置或测试曲目已改变，请查看最新测试结果');
    await probeProvider(p,true);
    if (latestConnectionCheck.get(p.id) !== check) throw problem('连接设置或测试曲目已改变，请查看最新测试结果');
    connectionTests.set(p.id,{...result,at:Date.now()});
    if (p.id==='qqmusic' && result.catalog?.authorized!=null)
      verifiedQQ=!!(result.catalog.authorized && result.catalog.searchVerified);
    changed();
    res.json(result);
  });
  app.post('/api/v1/connections/netease/login', async (req,res) => {
    const p = selectProvider('netease');
    if (!p.startLogin) throw problem('当前未配置网易云目录授权工具', 409);
    res.json(await p.startLogin({signal:AbortSignal.timeout(15000)}));
  });
  app.post('/api/v1/connections/netease/credentials', async (req,res) => {
    const p = selectProvider('netease');
    if (!p.configureCredentials) throw problem('此工作区未启用网易云连接',400);
    const {appId,privateKey}=req.body;
    if (typeof appId!=='string' || appId.length>128 || typeof privateKey!=='string' || privateKey.length>16000)
      throw problem('请填写网易云开放平台的 App ID 和配套私钥',400);
    const configured=await p.configureCredentials({appId,privateKey},{signal:AbortSignal.timeout(15000)});
    connections.save('netease',{useCatalog:true},inputSettings(engine.settings,{},selectProvider));
    clearConnectionCheck('netease');
    await probeProvider(p,true);
    changed();
    res.json({configured:configured.configured,appId:configured.appId,detail:configured.detail});
  });
  app.post('/api/v1/source/probes', (req,res) => res.json(sources.probe(req.body.mode)));
  // Legacy clients may still acknowledge a probe. New listeners already take requests on connection.
  app.post('/api/v1/source/activate', (req,res) => res.json({source:sources.view()}));
  app.post('/api/v1/source/reconnect', async (req, res) =>
    res.json(await sources.reconnect(engine.settings,req.body.mode)),
  );
  if (broadcast) app.post('/api/v1/broadcast/link', (_req,res)=>res.json(broadcast.link()));
  app.post('/api/v1/local/claim', (req, res) => {
    const result = local.claim(req.body.clientId);
    for (const provider of providers) if (provider===local || provider.builtin)
      engine.holds.delete('play:'+provider.id);
    engine.holds.delete('local');
    engine.changed();
    res.json(result);
  });
  app.post('/api/v1/local/poll', (req, res) => res.json(local.poll(req.body.lease)));
  app.post('/api/v1/local/report', (req, res) => {
    local.report(req.body);
    engine.changed();
    res.json({ ok: true });
  });
  app.get('/api/v1/debug/traces/:requestId', (req, res) => {
    const steps = engine.store.db
      .prepare('SELECT at,status,reason FROM trace WHERE requestId=? ORDER BY id')
      .all(req.params.requestId);
    if (!steps.length) throw problem('找不到点歌记录', 404);
    res.json({ steps });
  });
  if (profile === 'test')
    app.post('/api/v1/dev/replay', (req, res) => {
      const d = req.body.data;
      if (
        req.body.cmd !== 'LIVE_OPEN_PLATFORM_DM' ||
        !d?.room_id ||
        !d.msg_id ||
        typeof d.msg !== 'string' ||
        Number(d.dm_type || 0) !== 0
      )
        throw problem('请输入带房间与消息 ID 的普通弹幕样本', 400);
      res.json(
        engine.accept({
          id: d.msg_id,
          roomId: d.room_id,
          userId: d.open_id,
          username: d.uname,
          text: d.msg,
        }),
      );
    });
  app.use((req, res) => res.status(404).json({ error: '没有这个入口' }));
  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    if (err.name === 'TimeoutError' && req.path.startsWith('/api/v1/connections/'))
      return res.status(504).json({ error: '连接音乐平台超时。请检查网络，确认当前配置状态后重试。' });
    const status = err.status || err.statusCode || 400;
    res
      .status(status >= 400 && status < 600 ? status : 500)
      .json({ error: err.code === 'SQLITE_FULL' ? '存储空间不足' : err.message });
  });
  server.on('upgrade', (req, socket, head) => {
    if (!trusted(req)) return socket.destroy();
    if (broadcast && req.headers.origin && req.url==='/api/v1/broadcast/listen')
      return broadcast.attach(req,socket,head,'listen');
    if (!hasSession(req)) return socket.destroy();
    if (broadcast && req.headers.origin && req.url==='/api/v1/broadcast/send')
      return broadcast.attach(req,socket,head,'send');
    if (req.url === '/api/v1/netease/browser' && req.headers.origin && neteaseBrowser && connections.view().netease.useWeb)
      return neteaseBrowser.attach(req,socket,head,()=>{
        clearConnectionCheck('netease');
        changed();
      });
    if (req.url !== '/api/v1/events') return socket.destroy();
    ws.handleUpgrade(req, socket, head, (peer) => {
      peer.on('error', () => peer.terminate());
      peer.send(JSON.stringify({ revision }));
    });
  });
  let healthTimer;
  return {
    engine,
    async listen(port = 17321) {
      await new Promise((resolve, reject) => {
        const failed = (err) => {
          server.off('listening', listening);
          reject(err);
        };
        const listening = () => {
          server.off('error', failed);
          cookieName = 'songbox_' + server.address().port;
          resolve();
        };
        server.once('error', failed);
        server.once('listening', listening);
        server.listen(port, '127.0.0.1');
      });
      await sources.restore(engine.settings);
      await Promise.all(providers.map(p => probeProvider(p)));
      healthTimer = setInterval(() => providers.forEach(p => probeProvider(p)), 10000);
      engine.start();
      return server.address().port;
    },
    async close() {
      if (closed) return;
      closed = true;
      clearInterval(healthTimer);
      local.clearJob();
      for (const peer of ws.clients) peer.terminate();
      broadcast?.close();
      neteaseBrowser?.close();
      ws.close();
      const draining = server.listening
        ? new Promise((resolve) => server.close(resolve))
        : Promise.resolve();
      server.closeIdleConnections();
      await sources.close();
      await Promise.allSettled([...operations.values()]);
      await draining;
      await Promise.allSettled([...probing.values()]);
      await engine.close();
      await Promise.allSettled(providers.map((p) => Promise.resolve().then(() => p.close?.())));
      guard.close();
    },
  };
}
