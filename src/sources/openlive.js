import { setTimeout as delay } from 'node:timers/promises';
import { officialMessage, parseJson, positiveInt64 } from './messages.js';
import { authOrigin, platformError, postManaged, postOpenLive, SourceError } from './openlive-http.js';
import { approvedSocket, outbound, readPackets } from './openlive-protocol.js';

const defaults = {
  fetch: globalThis.fetch, createWebSocket: url => new WebSocket(url),
  wsHeartbeatMs: 20_000, projectHeartbeatMs: 20_000, ackTimeoutMs: 45_000,
  authTimeoutMs: 10_000, httpTimeoutMs: 8_000, retryBaseMs: 1_000, retryMaxMs: 30_000,
};
const decode = new TextDecoder('utf-8', { fatal: true });
function timing() {
  return {
    projectStartedAt: null, authenticatedAt: null, lastWsSentAt: null, lastWsAckAt: null,
    lastProjectSentAt: null, lastProjectAckAt: null,
  };
}
function safeError(error, fallback) {
  return error instanceof SourceError ? error : new SourceError(fallback);
}
function required(value, label) {
  if (typeof value !== 'string' || !value.trim() || value.length > 4096 || /[\r\n]/.test(value)) {
    throw new Error('请填写有效的' + label);
  }
  return value.trim();
}

export class OpenLiveSource {
  #roomId;
  #credentials;
  #onEvent;
  #onOfficial;
  #onStatus;
  #runtime;
  #run;
  #ticket;

  constructor(options, runtime = {}) {
    this.#roomId = positiveInt64(options.roomId, '房间号');
    const code = required(options.identityCode, '主播身份码');
    const origin = authOrigin(options.authOrigin);
    if (options.authOrigin && !origin) throw new Error('授权服务地址无效');
    this.#credentials = origin ? {origin,code} : {
      app: JSON.rawJSON(positiveInt64(options.appId, '项目 ID')),
      accessKeyId: required(options.accessKeyId, 'Access Key ID'),
      accessKeySecret: required(options.accessKeySecret, '签名密钥'),
      code,
    };
    this.#onEvent = options.onEvent;
    this.#onOfficial = options.onOfficial;
    this.#onStatus = options.onStatus ?? (() => {});
    if (typeof this.#onEvent !== 'function') throw new Error('需要弹幕接收函数');
    this.#runtime = { ...defaults, ...runtime };
  }

  async start() {
    if (this.#run?.controller.signal.aborted) await this.#run.job;
    if (this.#run) return this.#run.ready.promise;
    const run = { controller: new AbortController(), ready: Promise.withResolvers(),
      state: { mode: 'openlive', roomId: this.#roomId, lastGapAt: null, lastEventAt: null,
        invalidEvents: 0, platformCode: null, ...timing() } };
    this.#run = run;
    run.job = Promise.resolve().then(() => this.#projectLoop(run)).finally(() => {
      run.ready.resolve();
      this.#run = null;
    });
    return run.ready.promise;
  }

  async stop() {
    const run = this.#run;
    if (!run) return;
    run.controller.abort();
    await run.job;
  }

  #publish(run, changes) {
    run.state = { ...run.state, ...changes };
    this.#onStatus({ ...run.state });
  }

  async #post(operation, data, signal) {
    const {origin,code} = this.#credentials;
    if (origin) {
      const start = operation === 'start';
      const body = start ? {roomId:this.#roomId, identityCode:code} : {ticket:this.#ticket};
      const reply = await postManaged(operation, body, origin, this.#runtime, signal);
      if (start) {
        if (!/^[\w-]{43}$/.test(reply?.ticket)) throw new SourceError('授权服务未返回有效票据');
        this.#ticket = reply.ticket;
      }
      return reply;
    }
    return postOpenLive(operation, data, this.#credentials, this.#runtime, signal);
  }

  #backoff(attempt) {
    const { retryBaseMs, retryMaxMs } = this.#runtime;
    const exponential = retryBaseMs * 2 ** Math.min(attempt, 10);
    return Math.min(retryMaxMs, Math.round(exponential * (0.85 + Math.random() * 0.30)));
  }

  async #projectLoop(run) {
    const signal = run.controller.signal;
    const { code, app } = this.#credentials;
    let failures = 0;
    let final = { status: 'stopped', detail: '官方弹幕接收已停止' };
    while (!signal.aborted) {
      let gameId, issue, endFailed = false;
      this.#publish(run, { status: 'connecting', detail: '正在开启官方项目', platformCode: null, ...timing() });
      try {
        // A stop racing start must reap a newly granted game_id. Start has its own bounded timeout.
        const data = await this.#post('start', { code, app_id: app });
        gameId = data?.game_info?.game_id;
        if (typeof gameId !== 'string' || !gameId || gameId.length > 2048) {
          gameId = null;
          throw new SourceError('开启回复缺少有效的场次标识');
        }
        if (!signal.aborted) {
          const room = data?.anchor_info?.room_id;
          const officialRoom = typeof room === 'string' || Number.isSafeInteger(room) ? String(room) : '';
          if (officialRoom !== this.#roomId) {
            const detail = /^[1-9]\d{0,18}$/.test(officialRoom)
              ? '此身份码对应的官方长房号是 ' + officialRoom + '。请核对房间，确认属于自己后将该长号填入「直播间网址或房间号」并保存。'
              : '官方回复缺少有效房号，请核对项目和主播身份码';
            throw new SourceError(detail, { terminal: true });
          }
          const { auth_body: auth, wss_link: candidates } = data.websocket_info ?? {};
          const links = Array.isArray(candidates) ? [...new Set(candidates.filter(approvedSocket))] : [];
          if (typeof auth !== 'string' || !auth || !links.length) {
            throw new SourceError('开启回复缺少有效的鉴权包或官方加密长连接地址', { terminal: true });
          }
          this.#publish(run, { projectStartedAt: Date.now(), detail: '官方项目已开启，等待长连接鉴权' });
          run.ready.resolve();
          await this.#session(run, { gameId, auth, links, anchorId: data.anchor_info.open_id,
            stale: false, projectIssue: null });
        }
      } catch (error) {
        issue = safeError(error, '官方项目连接中断');
        // The receiving socket is already gone. Fallbacks can take over while /end is in flight.
        if (run.state.authenticatedAt) this.#publish(run, {
          status: issue.terminal ? (issue.ended ? 'stopped' : 'error') : 'reconnecting',
          detail: issue.message, platformCode: issue.code, authenticatedAt: null, lastGapAt: Date.now(),
        });
      } finally {
        if (gameId && issue?.code !== 7003) {
          try { await this.#post('end', { app_id: app, game_id: gameId }); }
          catch (error) { endFailed = error.code !== 7003; }
        }
      }

      const endNote = endFailed ? '。平台未确认结束，旧场次可能仍在等待超时' : '';
      if (signal.aborted) {
        final.detail += endNote;
        break;
      }
      if (issue?.terminal) {
        final = { status: issue.ended ? 'stopped' : 'error', detail: issue.message + endNote, platformCode: issue.code };
        break;
      }
      this.#publish(run, { status: 'reconnecting', detail: (issue?.message ?? '官方场次已中断') + endNote + '，即将重试',
        platformCode: issue?.code ?? null, lastGapAt: Date.now() });
      run.ready.resolve();
      if (run.state.lastProjectAckAt) failures = 0;
      await delay(this.#backoff(failures++), null, { signal }).catch(() => {});
    }
    this.#publish(run, final);
  }

  async #session(run, session) {
    const group = new AbortController();
    const signal = AbortSignal.any([run.controller.signal, group.signal]);
    session.phase = 'connecting';
    session.detail = '等待长连接鉴权';
    const guard = async task => {
      try { await task; } catch (error) { if (!signal.aborted) group.abort(error); }
    };
    await Promise.all([
      guard(this.#projectHeartbeat(run, session, signal)),
      guard(this.#sockets(run, session, signal)),
    ]);
    if (group.signal.aborted) throw group.signal.reason;
  }

  #report(run, session, changes = {}) {
    const status = session.phase === 'connected' && session.stale ? 'degraded' : session.phase;
    const extra = session.stale ? '项目心跳已超时，正在重试' : session.projectIssue;
    this.#publish(run, { status, detail: [session.detail, extra].filter(Boolean).join('。'), ...changes });
  }

  async #projectHeartbeat(run, session, signal) {
    const { projectHeartbeatMs, ackTimeoutMs } = this.#runtime;
    let watchdog;
    const arm = () => {
      clearTimeout(watchdog);
      watchdog = setTimeout(() => {
        if (!signal.aborted) {
          session.stale = true;
          this.#report(run, session);
        }
      }, ackTimeoutMs);
    };
    arm();
    let due = performance.now() + projectHeartbeatMs;
    try {
      while (!signal.aborted) {
        await delay(Math.max(0, due - performance.now()), null, { signal });
        due = performance.now() + projectHeartbeatMs;
        this.#report(run, session, { lastProjectSentAt: Date.now() });
        try {
          await this.#post('heartbeat', { game_id: session.gameId }, signal);
          if (signal.aborted) return;
          session.stale = false;
          session.projectIssue = null;
          arm();
          this.#report(run, session, { lastProjectAckAt: Date.now(), platformCode: null });
        } catch (error) {
          if (signal.aborted) return;
          if (error.terminal || error.code === 7003) throw error;
          session.projectIssue = '最近一次项目心跳未获确认，' + error.message;
          this.#report(run, session, { platformCode: error.code });
        }
      }
    } finally {
      clearTimeout(watchdog);
    }
  }

  async #sockets(run, session, signal) {
    let attempt = 0, next = 0;
    const rejected = new Set();
    while (!signal.aborted) {
      const url = session.links[next++ % session.links.length];
      session.detail = '正在连接弹幕服务器，等待鉴权应答';
      this.#report(run, session, { authenticatedAt: null, lastWsSentAt: null, lastWsAckAt: null });
      try {
        await this.#socket(run, session, url, signal);
      } catch (error) {
        if (signal.aborted) return;
        const failure = safeError(error, '弹幕长连接中断');
        if (failure.terminal || failure.code === 7003) throw failure;
        if (run.state.authenticatedAt) rejected.clear();
        if (failure.code !== null) {
          rejected.add(url);
          if (rejected.size === session.links.length) {
            throw new SourceError('所有长连接地址均拒绝本场鉴权，重新申请场次', { code: failure.code });
          }
        }
        if (run.state.lastWsAckAt) attempt = 0;
        session.phase = 'reconnecting';
        session.detail = failure.message + '，同场次重新连接';
        this.#report(run, session, { lastGapAt: Date.now() });
        await delay(this.#backoff(attempt++), null, { signal });
      }
    }
  }

  #socket(run, session, url, signal) {
    const socket = this.#runtime.createWebSocket(url);
    socket.binaryType = 'arraybuffer';
    return new Promise((resolve, reject) => {
      let finished = false, authenticated = false, heartbeat, deadline;
      const finish = error => {
        if (finished) return;
        finished = true;
        clearInterval(heartbeat);
        clearTimeout(deadline);
        signal.removeEventListener('abort', abort);
        socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null;
        if (socket.readyState < 2) socket.close();
        if (error) reject(error);
        else resolve();
      };
      const abort = () => finish();
      const watch = (ms, message) => {
        clearTimeout(deadline);
        deadline = setTimeout(() => finish(new SourceError(message)), ms);
      };
      const ping = () => {
        try {
          socket.send(outbound(2));
          this.#report(run, session, { lastWsSentAt: Date.now() });
        } catch { finish(new SourceError('长连接心跳发送失败')); }
      };
      const watchAck = () => watch(this.#runtime.ackTimeoutMs, '长连接心跳应答超时');
      const receive = (op, body) => {
        if (finished || signal.aborted) return;
        if (op === 8 && !authenticated) {
          const ack = parseJson(decode.decode(body));
          if (ack?.code !== 0) throw Number.isSafeInteger(ack?.code) ? platformError(ack.code) : new SourceError('长连接鉴权回复缺少成功码');
          authenticated = true;
          session.phase = 'connected';
          session.detail = '长连接鉴权成功，正在接收弹幕';
          this.#report(run, session, { authenticatedAt: Date.now() });
          this.#official({ type: 'verified', anchorId: session.anchorId });
          watchAck();
          heartbeat = setInterval(ping, this.#runtime.wsHeartbeatMs);
          ping();
        } else if (authenticated && op === 3 && run.state.lastWsSentAt) {
          watchAck();
          this.#report(run, session, { lastWsAckAt: Date.now() });
        } else if (authenticated && op === 5) {
          this.#message(run, session, body);
        }
      };

      signal.addEventListener('abort', abort, { once: true });
      watch(this.#runtime.authTimeoutMs, '长连接建立或鉴权超时');
      socket.onopen = () => {
        try { socket.send(outbound(7, session.auth)); }
        catch { finish(new SourceError('长连接鉴权发送失败')); }
      };
      socket.onmessage = ({ data }) => {
        try { readPackets(data, receive); }
        catch (error) { finish(safeError(error, '弹幕长连接数据格式异常')); }
      };
      socket.onerror = socket.onclose = () => finish(new SourceError('弹幕长连接已断开'));
      if (signal.aborted) abort();
    });
  }

  #official(message) {
    try { this.#onOfficial?.({ roomId: this.#roomId, ...message }); }
    catch { throw new SourceError('官方事件未能提交，已暂停接单。请检查存储并核对本场记录', { terminal: true }); }
  }

  #message(run, session, bytes) {
    let payload, event;
    try {
      payload = parseJson(decode.decode(bytes));
      event = officialMessage(payload, this.#roomId);
    } catch {
      this.#report(run, session, { invalidEvents: run.state.invalidEvents + 1, lastIssue: '弹幕缺少有效字段或不是 UTF-8 JSON' });
      return;
    }
    const data = payload?.data;
    const sameRoom = (typeof data?.room_id === 'string' || Number.isSafeInteger(data?.room_id)) &&
      String(data.room_id) === this.#roomId;
    if (sameRoom) {
      if (payload.cmd === 'LIVE_OPEN_PLATFORM_SEND_GIFT') this.#official({ type: 'gift', data });
      if ((payload.cmd === 'LIVE_OPEN_PLATFORM_LIVE_START' || payload.cmd === 'LIVE_OPEN_PLATFORM_LIVE_END') &&
          data.open_id && session.anchorId && data.open_id !== session.anchorId) return;
      if (payload.cmd === 'LIVE_OPEN_PLATFORM_LIVE_START') {
        if (Number.isSafeInteger(data.timestamp) && data.timestamp * 1000 <= Date.now() + 30_000)
          session.liveStartedAt = Math.max(session.liveStartedAt || 0, data.timestamp);
        this.#official({ type: 'start', data });
      }
      if (payload.cmd === 'LIVE_OPEN_PLATFORM_LIVE_END') {
        if (Number.isSafeInteger(data.timestamp) && data.timestamp < session.liveStartedAt) return;
        this.#official({ type: 'end', data });
      }
    }
    if ((payload?.cmd === 'LIVE_OPEN_PLATFORM_LIVE_END' && sameRoom)
        || (payload?.cmd === 'LIVE_OPEN_PLATFORM_INTERACTION_END' && payload.data?.game_id === session.gameId)) {
      throw new SourceError('平台已通知下播或结束推送，官方输入已停止', { terminal: true, ended: true });
    }
    if (!event) return;
    // The legacy DM reader normalizes identifiers. Restricted requests need
    // the exact string identity returned by the platform, without coercion.
    const exact = sameRoom && data.open_id === event.userId && data.msg_id === event.id &&
      Number.isSafeInteger(data.timestamp);
    try { this.#onEvent(event, undefined, exact); }
    catch { throw new SourceError('弹幕处理未能提交，已暂停接单。请检查存储并核对中断期间的请求', { terminal: true }); }
    this.#report(run, session, { lastEventAt: Date.now() });
  }
}
