import { execFile } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { normalize } from '../core/commands.js';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { catalogSource, checkCatalog, musicError, searchCatalog, searchLink, startNcmLogin, trackFromInput } from './desktop-catalog.js';
import { createNativeController, compatibleMedia, mediaIdentity } from './desktop-native.js';
import { findNcmCli } from './native/netease-cli.js';
import { NcmProfiles } from './native/netease-profile.js';

const labels = {netease:'网易云音乐', qqmusic:'QQ 音乐'};
const operatorStates = new Set(['playing','paused','ended','idle','unplayable']);
const terminal = new Set(['ended','error']);
const nativeEvidence = new Set(['matched_metadata','client_track_id']);

function conflict(message) { return musicError('ATTEMPT_CONFLICT', message, 409); }

function createProvider(id, options, native) {
  const {dataDir} = options;
  if (dataDir) mkdirSync(dataDir, {recursive:true});
  const db = new DatabaseSync(dataDir ? path.join(dataDir, 'desktop-music.sqlite') : ':memory:');
  db.exec('PRAGMA busy_timeout=3000');
  db.exec('CREATE TABLE IF NOT EXISTS catalog(provider TEXT,id TEXT,track TEXT NOT NULL,PRIMARY KEY(provider,id))');
  db.exec('CREATE TABLE IF NOT EXISTS handoffs(provider TEXT PRIMARY KEY,attempt TEXT NOT NULL)');
  db.exec('CREATE TABLE IF NOT EXISTS handoff_ids(provider TEXT,id TEXT,disposition TEXT NOT NULL,PRIMARY KEY(provider,id))');
  db.exec("INSERT OR IGNORE INTO handoff_ids SELECT provider,json_extract(attempt,'$.attemptId'),'issued' FROM handoffs");
  const readAttempt = db.prepare('SELECT attempt FROM handoffs WHERE provider=?');
  const writeAttempt = db.prepare('INSERT INTO handoffs(provider,attempt) VALUES(?,?) ON CONFLICT(provider) DO UPDATE SET attempt=excluded.attempt');
  const rememberId = db.prepare('INSERT INTO handoff_ids(provider,id,disposition) VALUES(?,?,?)');
  const seenId = db.prepare('SELECT disposition FROM handoff_ids WHERE provider=? AND id=?');
  function storedAttempt() {
    const row = readAttempt.get(id);
    return row ? JSON.parse(row.attempt) : null;
  }
  function outstanding(attempt) { return attempt && !terminal.has(attempt.state) && !attempt.silenced; }
  function recover(attempt) {
    // A previous start is uncertain. An acknowledged stop remains retired after a restart.
    if (!outstanding(attempt)) return attempt;
    return {...attempt, state:'awaiting_operator', confirmation:undefined, detail:'服务已重启，请核对客户端实际曲目与状态'};
  }
  function transaction(fn) {
    db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); db.exec('COMMIT'); return result; }
    catch (err) { db.exec('ROLLBACK'); throw err; }
  }
  const accounts = id === 'netease' && new NcmProfiles(db, options, transaction);
  let current = recover(storedAttempt());
  let evidence;
  let nativeView, automatic;
  const now = options.now || Date.now;
  const loginTasks = new Map();
  const recentTracks = new Map();
  let closed = false;

  function save() {
    const changed = db.prepare("UPDATE handoffs SET attempt=? WHERE provider=? AND json_extract(attempt,'$.attemptId')=?")
      .run(JSON.stringify(current), id, current.attemptId);
    if (!changed.changes) throw conflict('当前播放尝试已改变');
  }
  function listTracks() {
    return db.prepare('SELECT track FROM catalog WHERE provider=? ORDER BY rowid DESC').all(id).map(row => JSON.parse(row.track));
  }
  function pending() {
    if (!current || current.released || terminal.has(current.state)) return null;
    const view = nativeView || current;
    return {attemptId:current.attemptId, trackId:current.track.id, title:current.track.title, artist:current.track.artist,
      url:current.track.url, state:view.state, detail:view.detail,
      automatic:!!automatic, estimated:!!view.estimated,
      positionMs:view.positionMs, durationMs:view.durationMs || current.track.durationMs,
      manual:view.state !== 'starting' && !automatic && !nativeEvidence.has(view.confirmation)};
  }
  function snapshotValue() {
    if (!current) return {state:'idle', trackId:null};
    const out = {attemptId:current.attemptId, trackId:current.track.id, state:current.state};
    if (current.confirmation) out.confirmation = current.confirmation;
    if (nativeEvidence.has(current.confirmation)) {
      out.nativeTrackId = current.confirmation === 'client_track_id' ? current.track.id : null;
      if (Number.isFinite(evidence?.position)) out.positionMs = evidence.position;
      if (evidence?.duration > 0) out.durationMs = evidence.duration;
    }
    if (current.detail) out.detail = current.detail;
    return out;
  }
  function checkAttempt(attemptId, trackId) {
    if (typeof attemptId !== 'string' || !attemptId || !current || current.attemptId !== attemptId ||
        current.track.id !== trackId || JSON.parse(readAttempt.get(id).attempt).attemptId !== attemptId) {
      throw conflict('当前曲目或播放尝试已改变，请刷新控制台');
    }
  }
  async function readMedia(signal) {
    try { return await native.read(id, signal); }
    catch { signal?.throwIfAborted(); return null; }
  }
  async function desktopStatus(signal) {
    if (options.builtin) return {dispatchEnabled:false,playbackConfirmed:null,
      detail:id==='netease' ? '内置播放器在轮到歌曲时检查公开音频' : '匹配到曲目后，内置播放器会向 QQ 音乐请求完整音频'};
    const capabilities = await native.probe(id, signal);
    const view = nativeView || current;
    const playbackConfirmed = current && !current.released && !terminal.has(current.state)
      ? !current.silenced && view.state === 'playing' && nativeEvidence.has(view.confirmation) : null;
    return {...capabilities, playbackConfirmed};
  }
  function finish(state, detail) {
    current.state = state;
    current.detail = detail;
    if (state === 'ended') current.silenced = true;
    save();
    return {...snapshotValue(), confirmation:'automatic'};
  }

  // Opt into unattended transitions only after a successful queue dispatch.
  // Never restart a timer on recovery or after manual intervention.
  function observeQueue(media) {
    if (!automatic) return observeMedia(media);
    const {track} = current;
    const time = now(), elapsed = time - automatic.sentAt;
    const same = compatibleMedia(track,media);
    // Missing tags are not evidence that the wrong recording is playing.
    const different = Boolean(media && !same && (media.nativeTrackId ? media.nativeTrackId !== track.id :
      media.title && (normalize(media.title) !== normalize(track.title) || media.artist)));
    const atEnd = evidence?.confirmed && evidence.duration - evidence.position <= 2500;
    const previous = atEnd ? evidence.position : automatic.lastPosition;
    const reset = same && media.positionMs < 2000 && previous - media.positionMs > 2500;
    if (media && (atEnd || automatic.estimatedEnd) && (media.state === 'idle' || different || reset)) {
      return finish('ended',atEnd ? '客户端已到曲尾并停止或切换了曲目' : '按客户端时长估算结束，已检测到停播或换曲');
    }
    const snap = evidence && observeMedia(media);
    if (snap && snap.state !== 'awaiting_operator') {
      if (snap.state === 'ended') return {...snap,confirmation:'automatic'};
      if (snap.state === 'paused' || snap.positionMs !== automatic.lastPosition) {
        automatic.lastPosition = snap.positionMs;
        automatic.lastSample = time;
      }
      if (snap.state === 'paused' || time - automatic.lastSample < 6000) return snap;
    }
    const pending = {attemptId:current.attemptId,trackId:track.id,state:'starting',confirmation:'automatic'};
    if (current.state === 'paused' && !media) return snapshotValue();
    if (different && elapsed >= 12000) {
      if (!evidence.confirmed) return finish('error','客户端未切到目标曲目，请检查账号播放权限或试听限制');
      automatic = null;
      return {...snap,detail:'客户端中途换了歌曲，请核对后再继续'};
    }
    // QQ search may omit both album and duration. A matching timeline can
    // guide the estimate without claiming that a particular MID was verified.
    if (same && Number.isFinite(media.durationMs) && media.durationMs > 0)
      automatic.duration = media.durationMs;
    const duration = track.durationMs || evidence?.duration || automatic.duration;
    // Never claim that the listener heard audio based on elapsed time.
    if (media?.state === 'paused' && !different) {
      automatic.lastPosition = Number.isFinite(media.positionMs) ? Math.max(0,media.positionMs) : automatic.lastPosition || 0;
      automatic.lastSample = time;
      return {...pending,state:'paused',positionMs:automatic.lastPosition,durationMs:duration,detail:'客户端已暂停，请在客户端继续播放'};
    }
    if (duration > 0 && (!media || media.state === 'unknown' || (!different && media.state === 'playing'))) {
      if (!evidence?.confirmed && same && Number.isFinite(media.positionMs) &&
          media.positionMs >= 0 && media.positionMs <= duration &&
          media.positionMs !== automatic.lastPosition && !evidence?.needsReset) {
        automatic.lastPosition = media.positionMs;
        automatic.lastSample = time;
      }
      const position = automatic.lastSample !== undefined ?
        automatic.lastPosition + time - automatic.lastSample : elapsed;
      automatic.estimatedEnd = same && duration - position <= 2500 && duration > 5000;
      if (position >= duration + 2000)
        return finish('ended','按曲目时长估算结束，客户端未回传完整进度');
      return {...pending,estimated:true,positionMs:Math.min(position,duration),durationMs:duration,
        detail:'已请求客户端播放，按曲目时长估算进度，未确认出声'};
    }
    if (elapsed >= 12000) {
      if (media?.state === 'idle' && !evidence?.confirmed) return finish('error','客户端未开始播放，已跳过');
      automatic = null;
      return {...pending,state:'awaiting_operator',detail:'客户端没有提供可用的进度或时长，请核对本次播放'};
    }
    return {...pending,detail:'正在等待客户端回传曲目信息'};
  }

  function observeMedia(media) {
    const unknown = (detail = !evidence.confirmed && evidence.handoffDetail ||
      '请核对客户端，当前媒体信息、版本或进度不足以确认这次播放') =>
      ({attemptId:current.attemptId, trackId:current.track.id, state:'awaiting_operator', detail});
    const track = current.track;
    const identity = mediaIdentity(track, media);
    if (!identity || evidence.others.some(t => compatibleMedia(t, media))) return unknown();
    const position = media.positionMs, duration = media.durationMs;
    if (!Number.isFinite(position) || position < 0 || !Number.isFinite(duration) || duration <= 0 ||
        position > duration + 2000) return unknown();
    if (evidence.needsReset) {
      // An old play of the same recording can still be moving after the OS accepts a new command.
      if (position > 3000 || (evidence.baseline !== null && position >= evidence.baseline)) return unknown();
      evidence.needsReset = false;
    }
    const advanced = evidence.position !== undefined && position > evidence.position;
    const nearEnd = duration - position <= 1000;
    const wasNearEnd = evidence.duration > 0 && evidence.duration - evidence.position <= 2000;
    evidence.position = position;
    evidence.duration = duration;
    if (media.state === 'playing' && (advanced || evidence.confirmed)) {
      evidence.confirmed = true;
      current.state = 'playing';
      current.confirmation = identity;
      current.detail = identity === 'client_track_id' ? 'QQ 音乐播放栏回读到目标 MID，媒体时间线已推进'
        : 'Windows 回读的应用、曲目信息及时间线已匹配';
    } else if (evidence.confirmed && ['paused','idle'].includes(media.state)) {
      current.confirmation = identity;
      if (nearEnd && wasNearEnd) {
        if (!(track.durationMs > 0) && !automatic) {
          return unknown('客户端已到媒体末端，曲库缺少全曲时长。请核对是否完整播完或仅为试听片段');
        }
        current.state = 'ended';
        current.silenced = true;
        current.detail = '客户端媒体进度已到末尾，已停声';
        save();
      } else {
        current.state = 'paused';
        current.detail = 'Windows 回读到客户端已停声';
      }
    } else return unknown();
    return snapshotValue();
  }

  return {
    id, label:labels[id], searchInBackground:true, listTracks, pending,
    autoSelect:true,
    output() { return native.output(id); },
    searchUrl(query) { return searchLink(id, query); },
    async addTrack(input) {
      const track = trackFromInput(id, input, {registered:true});
      db.prepare('INSERT INTO catalog(provider,id,track) VALUES(?,?,?) ON CONFLICT(provider,id) DO UPDATE SET track=excluded.track')
        .run(id, track.id, JSON.stringify(track));
      return track;
    },
    async search(query, {signal,originalQuery=query} = {}) {
      const tracks = await searchCatalog(id, originalQuery, listTracks(), accounts && catalogSource(id,options.env) !== 'netease-web' ? accounts.searchContext() : options, signal);
      for (const t of tracks) {
        recentTracks.delete(t.id);
        recentTracks.set(t.id, t);
      }
      while (recentTracks.size > 500) recentTracks.delete(recentTracks.keys().next().value);
      return tracks;
    },
    async testConnection(query = '晴天', {signal} = {}) {
      const cli = accounts && catalogSource(id,options.env) !== 'netease-web';
      const pending = cli && accounts.pending();
      const config = cli ? accounts.context(pending || accounts.active(), !!pending) : options;
      const [catalog, desktop] = await Promise.all([checkCatalog(id, query, listTracks(), config, signal), desktopStatus(signal)]);
      if (pending && catalog.authorized && catalog.searchVerified) await accounts.promote(pending);
      return {provider:id, query, catalog, desktop};
    },
    ...(accounts && {
      configureCredentials(input, {signal} = {}) {
        return accounts.stage(input, signal);
      },
      async startLogin({signal} = {}) {
        const record = accounts.pending() || accounts.active();
        if (!record && !options.env.BILISONGBOX_NCM_CLI) {
          throw musicError('LOGIN_REQUIRED','请先保存网易云开放平台的 App ID 和 Private Key，或启用本机已有的官方目录配置');
        }
        const account = record?.account || 'system';
        if (!loginTasks.has(account)) loginTasks.set(account,
          startNcmLogin(accounts.context(record), signal).finally(() => loginTasks.delete(account)));
        return loginTasks.get(account);
      }
    }),
    async probe({signal} = {}) {
      signal?.throwIfAborted();
      const [desktop, cli] = await Promise.all([desktopStatus(signal), id === 'netease' && catalogSource(id,options.env) !== 'netease-web' && findNcmCli(options.env)]);
      signal?.throwIfAborted();
      return {available:true, searchInBackground:true, manual:true, ...desktop,
        catalogSource:catalogSource(id, options.env), ...(accounts && {cliDetected:!!cli, ...accounts.view()}),
        catalogCount:db.prepare('SELECT count(*) AS n FROM catalog WHERE provider=?').get(id).n};
    },
    retireUnsent(attemptId) {
      if (typeof attemptId !== 'string' || !attemptId || attemptId.length > 128) return false;
      return transaction(() => {
        if (outstanding(storedAttempt())) return false;
        const prior = seenId.get(id, attemptId);
        if (prior) return prior.disposition === 'retiredUnsent';
        rememberId.run(id, attemptId, 'retiredUnsent');
        return true;
      });
    },
    async play(input, {attemptId, signal, autoAdvance=false} = {}) {
      signal?.throwIfAborted();
      const track = trackFromInput(id, input);
      if (track.playable === false) throw musicError('UNPLAYABLE', '平台标记此曲不可播放', 422);
      if (typeof attemptId !== 'string' || !attemptId || attemptId.length > 128) throw conflict('缺少有效的播放尝试编号');
      const created = transaction(() => {
        const last = storedAttempt();
        if (last?.attemptId === attemptId) {
          if (last.track.id !== track.id) throw conflict('此前的派发编号对应其他歌曲');
          if (current?.attemptId !== attemptId) current = recover(last);
          return false;
        }
        if (outstanding(last)) throw conflict('请先确认上一首已经结束或停声');
        if (seenId.get(id, attemptId)) throw conflict('这个播放尝试编号已使用');
        const job = {attemptId, track, state:'awaiting_operator', detail:'请在已登录的音乐客户端播放此曲并核对'};
        // Persist both ID and target before any OS command, including across two service connections.
        rememberId.run(id, attemptId, 'issued');
        writeAttempt.run(id, JSON.stringify(job));
        current = job;
        return true;
      });
      if (!created) return snapshotValue();
      automatic = undefined;
      evidence = undefined;
      nativeView = autoAdvance && native.canDispatch(id) ? {state:'starting',detail:'正在发送播放请求'} : undefined;
      if (native.canObserve(id)) {
        let before;
        try { before = await readMedia(signal); }
        catch (error) { nativeView = undefined; throw error; }
        if (current.attemptId !== attemptId || current.confirmation === 'operator') return snapshotValue();
        const same = before?.state === 'playing' && compatibleMedia(track, before);
        evidence = {sameBefore:same,baseline:same && Number.isFinite(before.positionMs) ? before.positionMs : null,
          needsReset:!before || same, others:[...recentTracks.values(), ...listTracks()].filter(t => t.id !== track.id)};
      }
      if (native.canDispatch(id)) {
        try {
          await native.dispatch(id, track, signal);
          if (current.attemptId !== attemptId || current.confirmation === 'operator') return snapshotValue();
          if (autoAdvance) {
            automatic = {sentAt:now()};
            if (evidence && !evidence.sameBefore) evidence.needsReset = false;
            nativeView = {state:'starting',detail:'正在等待客户端回传进度'};
          }
          current.detail = '已发出播放请求，尚未确认客户端正在播放这首歌';
        } catch {
          nativeView = undefined;
          current.detail = '客户端未确认此次派发';
        }
        if (evidence) evidence.handoffDetail = current.detail;
      }
      return snapshotValue();
    },
    report({attemptId,trackId,state} = {}) {
      checkAttempt(attemptId, trackId);
      if (current.released) throw conflict('这次播放尝试已停声并清退');
      if (!operatorStates.has(state)) throw musicError('INVALID_INPUT', '未知的人工回报状态', 400);
      const next = state === 'unplayable' ? 'error' : state;
      if (terminal.has(current.state) && current.state !== next) throw conflict('这次播放尝试已结束');
      automatic = undefined;
      current.state = next;
      nativeView = undefined;
      current.confirmation = 'operator';
      current.silenced = ['idle','ended','error'].includes(next);
      current.detail = next === 'error' ? '主播已确认当前曲目不可完整播放' : '主播已核对客户端';
      save();
      return snapshotValue();
    },
    async snapshot({signal} = {}) {
      signal?.throwIfAborted();
      if (!current && native.canObserve(id)) {
        const media = await readMedia(signal);
        const state = ['playing','paused','idle'].includes(media?.state) ? media.state : 'unknown';
        const view = {state, trackId:media?.nativeTrackId || null};
        if (Number.isFinite(media?.positionMs)) view.positionMs = media.positionMs;
        if (media?.durationMs > 0) view.durationMs = media.durationMs;
        return view;
      }
      if ((evidence || automatic) && current && !current.silenced && current.confirmation !== 'operator' && !terminal.has(current.state)) {
        const attempt = current.attemptId;
        const media = await readMedia(signal);
        if (current.attemptId === attempt && current.confirmation !== 'operator' && !current.silenced) {
          nativeView = observeQueue(media);
          return nativeView;
        }
      }
      return snapshotValue();
    },
    async stop({attemptId,signal} = {}) {
      signal?.throwIfAborted();
      checkAttempt(attemptId, current?.track.id);
      if (current.confirmation === 'operator' && ['paused','idle','ended','error'].includes(current.state)) {
        current.silenced = true;
        current.released = true;
        save();
        return snapshotValue();
      }
      if (evidence && native.canObserve(id)) {
        const track = current.track;
        const media = await readMedia(signal);
        checkAttempt(attemptId, track.id);
        const identity = mediaIdentity(track, media);
        if (identity && !evidence.others.some(t => compatibleMedia(t, media))) {
          let quiet = ['paused','idle'].includes(media.state);
          if (!quiet && media.state === 'playing' && evidence.confirmed && await native.pause(id, track, signal, identity)) {
            for (let i = 0; i < 4 && !quiet; i++) {
              if (i) await delay(125, undefined, {signal});
              const after = await readMedia(signal);
              quiet = !!mediaIdentity(track, after) && ['paused','idle'].includes(after.state);
            }
          }
          checkAttempt(attemptId, track.id);
          if (quiet) {
            current.state = 'paused';
            current.confirmation = identity;
            current.silenced = true;
            current.released = true;
            current.detail = 'Windows 回读确认目标客户端已停声';
            save();
            return snapshotValue();
          }
        }
      }
      if (automatic) {
        automatic = null;
        current.state = 'awaiting_operator';
        current.detail = '切歌时无法自动核实停声。请在客户端暂停后，点「已在客户端暂停」再切歌。';
        nativeView = undefined;
        evidence = undefined;
      }
      throw conflict('请先在原客户端暂停，再在控制台确认停声');
    },
    close() {
      if (closed) return;
      closed = true;
      db.close();
      native.close();
    }
  };
}

export function createDesktopProviders(options = {}) {
  const opts = {env:process.env, platform:process.platform, runFile:promisify(execFile), fetchImpl:fetch, ...options};
  const native = createNativeController(opts);
  return Object.keys(labels).map(id => createProvider(id, opts, native));
}
