import { randomUUID } from 'node:crypto';
import { Store } from './store.js';
import { GiftLedger } from './gifts.js';
import { parseCommand, matchTracks, selectionMatches, songQuery } from './commands.js';
export { parseCommand, matchTracks };

export function problem(message, status = 409) {
  return Object.assign(new Error(message), { status });
}
const unavailable = new Set(['PROVIDER_UNAVAILABLE', 'LOGIN_REQUIRED', 'RATE_LIMIT']);
const audible = new Set(['starting', 'playing']);
const songErrors = new Set(['UNPLAYABLE', 'TRACK_NOT_FOUND']);
const queueCapacity = 200;
const confirmMatch = '找到相近的歌名或歌手，请点选确认';
const defaults = {
  defaultProvider: 'local',
  logPath: '',
  roomId: '',
  logFormat: 'jsonl',
  giftMode: 'free',
  giftPrice: 300,
  perUserLimit: 3,
};

async function limited(task, milliseconds, outer) {
  const timeout = AbortSignal.timeout(milliseconds);
  const signal = outer ? AbortSignal.any([outer, timeout]) : timeout;
  signal.throwIfAborted();
  let rejectAbort;
  const aborted = new Promise((_, reject) => {
    rejectAbort = () => reject(signal.reason);
  });
  signal.addEventListener('abort', rejectAbort, { once: true });
  try {
    return await Promise.race([Promise.resolve().then(() => task(signal)), aborted]);
  } finally {
    signal.removeEventListener('abort', rejectAbort);
  }
}

export class QueueEngine {
  constructor({
    dbPath,
    providers,
    now = Date.now,
    builtin = false,
    searchTimeoutMs = 8000,
    choiceMs = 30000,
    intervalMs = 500,
  }) {
    this.store = new Store(dbPath, now);
    this.builtin = builtin;
    this.providers = new Map(providers.map((p) => [p.id, p]));
    this.now = now;
    this.searchTimeoutMs = searchTimeoutMs;
    this.choiceMs = choiceMs;
    this.intervalMs = intervalMs;
    this.searches = new Map();
    this.snapshotBefore = new Map();
    this.holds = new Map();
    this.lifetime = new AbortController();
    this.settings = { ...defaults, ...this.store.setting('settings', {}) };
    this.gifts = new GiftLedger(this);
    this.pauseReason = this.store.setting('pauseReason', '');
    this.store.db.exec("UPDATE requests SET status='received' WHERE status='resolving'");
    if (builtin) {
      // A previous desktop handoff cannot resume in the browser. Re-resolve
      // legacy choices and unconfirmed requests, retaining order and IDs.
      for (const row of this.rows()) {
        if (row.status==='choice' || audible.has(row.status) ||
            (row.status==='ready' && !this.store.setting('builtinQueue',false))) {
          const selected = row.track?.fromLibrary;
          this.store.update(row.seq,{status:selected ? 'ready' : 'received',provider:row.searchPlan?.order[0] || row.provider,
            track:selected ? {...row.track,audioProvider:undefined} : null,candidates:[],attemptId:null,attemptAt:null,positionMs:-1,choiceSince:null,
            searchTries:0,retryAt:0,reason:selected ? '' : '已切换到内置播放器，重新查歌'});
        }
      }
      this.store.setSetting('builtinQueue',true);
      if (/^(播放命令结果待核对|播放器状态待核对)/u.test(this.pauseReason)) this.resume();
    }
    this.recovering = new Set(
      this.store
        .active()
        .filter((row) => audible.has(row.status))
        .map((row) => row.seq),
    );
    for (const seq of this.recovering) {
      this.store.update(seq, {
        status: 'starting',
        positionMs: -1,
        lastAdvanceAt: this.now(),
        reason: '重启后正在核对原播放尝试',
      });
    }
    this.onChange = () => {};
  }
  get paused() {
    return !!this.pauseReason;
  }
  setSettings(changes) {
    const next = { ...this.settings, ...changes };
    this.store.transaction(() => this.writeSettings(next));
    this.settings = next;
    this.onChange();
  }
  writeSettings(next) {
    if (!['free', 'lifetime'].includes(next.giftMode)) throw problem('未知点歌限制模式', 400);
    if (!Number.isSafeInteger(next.giftPrice) || next.giftPrice <= 0)
      throw problem('礼物门槛必须是正整数', 400);
    if (!Number.isInteger(next.perUserLimit) || next.perUserLimit < 1 || next.perUserLimit > queueCapacity)
      throw problem(`每人点歌上限必须是 1 至 ${queueCapacity} 的整数`, 400);
    this.gifts.settingsChanged(next);
    this.store.setSetting('settings', next);
  }
  receiveOfficial(message) {
    const received = this.store.transaction(() => {
      const credited = this.gifts.receive(message);
      if (credited && this.settings.giftMode === 'lifetime') this.gifts.retry(credited, event => this.#admit(event, { official: true }, true));
      return !!credited;
    });
    // The start reply does not prove gift permissions. Only show this after
    // a qualifying notification and any pending order have been committed.
    if (received) this.gifts.giftReceived = true;
    this.changed();
  }
  pause(reason = '主播已暂停派歌') {
    this.store.setSetting('pauseReason', reason);
    this.pauseReason = reason;
    this.onChange();
  }
  resume() {
    this.holds.clear();
    this.pause('');
  }
  row(seq) {
    return this.store.row(seq);
  }
  rows() {
    return this.store.active();
  }
  recent() {
    return this.store.history();
  }
  checkpoint(key) {
    return this.store.checkpoint(key);
  }
  saveCheckpoint(checkpoint) {
    this.store.saveCheckpoint(checkpoint);
  }

  randomSettings() {
    if (!this.providers.get('netease')?.randomSongs) return null;
    return this.store.setting('randomSongs',{source:'roam',playlistId:'',recent:10});
  }

  randomHistory(rule) {
    return rule.source==='roam' ? this.store.recentlyPlayed(200,true) : this.store.recentlyPlayed(rule.recent);
  }

  searchOrder() {
    const platforms = [...this.providers.keys()].filter(id => id !== 'local');
    const preferred = this.settings.defaultProvider;
    const order = platforms.includes(preferred)
      ? [preferred, ...platforms.filter(id => id !== preferred)]
      : platforms;
    if (this.providers.has('local')) order.push('local');
    return order;
  }

  accept(event, checkpoint = null, { manual = false, provider, literalQuery, trackId, official = false } = {}) {
    const command = manual && literalQuery ? { query: literalQuery, provider, trackId } : parseCommand(event.text, provider);
    if (!command || !event.id || !event.roomId) {
      this.saveCheckpoint(checkpoint);
      return { ignored: true, reason: '未识别点歌指令' };
    }
    const result = this.store.transaction(() => {
      this.saveCheckpoint(checkpoint);
      return this.#admit(event, { manual, command, official });
    });
    if (!result.duplicate && result.seq !== undefined) this.changed();
    return result;
  }

  #admit(event, { manual = false, command = parseCommand(event.text), official }, retry = false) {
    // Decide trust before touching the shared message ID. A mirrored log or
    // browser batch may arrive before the actual authenticated message.
    const restricted = !manual && this.settings.giftMode !== 'free';
    if (restricted && (!official || !this.gifts.verified || event.roomId !== this.settings.roomId))
      return { ignored: true, reason: '礼物点歌仅接收已核验的本房间官方弹幕' };
    const isRandom = !command.provider && (command.query === '随机' ||
      (manual && /^点歌\s*随机$/u.test(command.query)));
    const random = isRandom ? this.randomSettings() : null;
    const order = isRandom ? ['netease'] : command.provider ? [command.provider] : this.searchOrder();
    const key = JSON.stringify([manual ? 'manual' : 'bilibili', String(event.roomId), String(event.id)]);
    const db = this.store.db;
    const seen = db.prepare('SELECT seq,reason FROM seen WHERE key=?').get(key);
    if (seen) return { ...seen, duplicate: true, ignored: seen.seq === null };
    if (restricted && !retry && db.prepare('SELECT 1 FROM gift_waiting WHERE key=?').get(key))
      return { duplicate: true, ignored: true, waiting: true, reason: '等待礼物到账' };
    const pending = this.rows();
    const userId = String(event.userId || '');
    const { perUserLimit } = this.settings;
    let reason = isRandom && (!random || random.source==='off') ? '随机点歌已关闭或当前播放器不支持'
      : !this.providers.has(order[0])
      ? '未配置这个音乐平台'
      : pending.length >= queueCapacity
        ? '队列已满'
        : !manual && userId && pending.filter((row) => row.userId === userId).length >= perUserLimit
          ? `每人最多同时点${'一二三四五六七八九十'[perUserLimit - 1] ?? perUserLimit}首（含正在播放）`
          : '';
    const check = restricted && !reason ? this.gifts.check(event) : {};
    if (check.waiting && (retry || this.gifts.wait(key, event)))
      return { seq: null, ignored: true, waiting: true, reason: check.reason };
    if (check.reason) reason = check.waiting ? '等待礼物的请求已满' : check.reason;
    let seq = null;
    if (!reason) {
      // Only a manual selection can name a track. Read its metadata from the
      // current library, after checking request idempotency, never from the UI.
      let selected;
      if (manual && command.trackId) {
        selected = this.providers.get(command.provider)?.listTracks?.().find(t => t.id === command.trackId);
        if (!selected) throw problem('曲库中已找不到这首歌，请重新选择');
      }
      const plan = random ? {order,random,attempted:[]} : order.length>1 ? {order} : null;
      const insert = db.prepare(`INSERT INTO requests
        (requestId,eventKey,query,provider,searchPlan,requestedBy,userId,createdAt) VALUES (?,?,?,?,?,?,?,?)`)
        .run(randomUUID(), key, command.query, order[0], plan ? JSON.stringify(plan) : null,
          String(event.username || '观众').slice(0, 60), userId, this.now());
      seq = Number(insert.lastInsertRowid);
      if (selected) this.store.update(seq,{status:'ready',track:{...selected,fromLibrary:true}},['received']);
    } else if (restricted) this.gifts.record('reject', event, { reason });
    db.prepare('INSERT INTO seen(key,seq,reason,createdAt) VALUES (?,?,?,?)')
      .run(key, seq, reason, this.now());
    return { seq, ignored: !!reason, reason };
  }

  changed() {
    this.onChange();
    if (this.timer && !this.closed) this.tick().catch((err) => this.fail(err));
  }
  fail(err) {
    if (!this.closed && !this.paused) this.pause('调度异常，已保留队列。' + err.message);
  }
  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick().catch((err) => this.fail(err)), this.intervalMs);
    this.changed();
  }
  tick() {
    if (this.closed) return Promise.resolve();
    if (!this.working)
      this.working = Promise.resolve()
        .then(() => this.step())
        .finally(() => {
          this.working = null;
        });
    return this.working;
  }
  setRow(seq, fields, states) {
    if (this.closed) return false;
    const changed = this.store.update(seq, fields, states);
    if (changed) this.onChange();
    return changed;
  }
  cancel(seq) {
    if (
      !this.setRow(seq, { status: 'cancelled', reason: '主播已取消' }, [
        'received',
        'resolving',
        'choice',
        'ready',
      ])
    ) {
      throw problem('此项已结束或已派发，请核对当前播放');
    }
    this.searches.get(seq)?.controller.abort();
    this.changed();
  }
  move(seq, input) {
    const { direction, expectedNeighborSeq, requestId } = input ?? {};
    if (
      !Number.isSafeInteger(seq) || seq < 1 ||
      !Number.isSafeInteger(expectedNeighborSeq) || expectedNeighborSeq < 1
    )
      throw problem('请提供有效的点歌单号和相邻单号', 400);
    if (!['up', 'down', 'top'].includes(direction)) throw problem('未知的调序操作', 400);
    if (typeof requestId !== 'string' || !requestId.trim() || requestId.length > 128)
      throw problem('请提供有效的调序请求编号', 400);

    let stopSearch;
    const applied = this.store.transaction(() => {
      const db = this.store.db;
      const previous = db.prepare('SELECT * FROM queue_moves WHERE requestId=?').get(requestId);
      if (previous) {
        if (previous.seq !== seq || previous.direction !== direction || previous.neighborSeq !== expectedNeighborSeq)
          throw problem('此请求编号已用于其他调序操作');
        return false;
      }
      const rows = this.rows();
      const pending = rows.filter((row) => !audible.has(row.status));
      const from = pending.findIndex((row) => row.seq === seq);
      if (from < 0) throw problem('此项已派发或已离开待播队列，请刷新');
      const to = direction === 'top' ? 0 : from + (direction === 'up' ? -1 : 1);
      if (from === to || pending[to]?.seq !== expectedNeighborSeq)
        throw problem('待播顺序已改变，请刷新后重试');
      this.store.moveWithin(pending, from, to);

      const head = rows[0];
      if (!audible.has(head.status) && (from === 0 || to === 0)) {
        if (head.choiceSince !== null) this.store.update(head.seq, { choiceSince: null });
        if (head.status === 'resolving' && !this.providers.get(head.provider)?.searchInBackground) {
          this.store.update(head.seq, { status: 'received' }, ['resolving']);
          stopSearch = this.searches.get(head.seq)?.controller;
        }
      }
      db.prepare('INSERT INTO queue_moves(requestId,seq,direction,neighborSeq) VALUES (?,?,?,?)')
        .run(requestId, seq, direction, expectedNeighborSeq);
      return true;
    });
    if (applied) {
      stopSearch?.abort();
      this.changed();
    }
    return { seq, direction };
  }
  choose(seq, trackId) {
    const item = this.row(seq);
    const track = item?.candidates.find((x) => x.id === String(trackId));
    if (
      !track ||
      !this.setRow(seq, { status: 'ready', track, candidates: [], choiceSince: null, reason: '' }, [
        'choice',
      ])
    )
      throw problem('候选或排号已改变');
    this.changed();
  }
  retry(seq) {
    const item = this.row(seq);
    const plan = item?.searchPlan;
    const restart = plan ? {provider:plan.order[0], searchPlan:plan.random ? plan : {order:plan.order}} : {};
    if (
      !this.setRow(
        seq,
        { ...restart, status: 'received', searchTries: 0, retryAt: 0, choiceSince: null, candidates: [], reason: '' },
        ['choice', 'received'],
      )
    )
      throw problem('当前状态无法重新检索');
    this.holds.delete(item.provider);
    if (plan?.issue) this.holds.delete(plan.issue.provider);
    this.changed();
  }

  scheduleSearches(rows) {
    const head = rows[0]?.seq;
    for (const row of rows) {
      if (this.searches.size >= 4) return;
      if (row.status !== 'received' || this.searches.has(row.seq) || row.retryAt > this.now()) continue;
      const p = this.providers.get(row.provider);
      if (row.searchPlan?.random && !p?.randomSongs) {
        this.setRow(row.seq,{status:'failed',reason:'当前播放器不支持随机点歌'},['received']);
        continue;
      }
      if (!p || (this.blocked(p.id) && !row.searchPlan?.random)) {
        if (row.searchPlan) this.advanceSearch(row, this.holds.get(row.provider)?.reason || '音源当前不可用', ['received']);
        continue;
      }
      if (!p.searchInBackground && row.seq !== head) continue;
      if ([...this.searches.values()].filter((job) => job.provider === p.id).length >= 2) continue;
      this.setRow(row.seq, { status: 'resolving', reason: '' }, ['received']);
      const controller = new AbortController();
      const job = { provider: p.id, controller };
      this.searches.set(row.seq, job);
      job.promise = this.resolve(row, p, controller.signal)
        .catch((err) => this.fail(err))
        .finally(() => this.searches.delete(row.seq));
    }
  }
  blocked(id) {
    const hold = this.holds.get(id);
    if (hold && hold.until > this.now()) return true;
    this.holds.delete(id);
    return false;
  }
  hold(id, reason, wait = 5000) {
    this.holds.set(id, { reason, until: this.now() + wait });
  }
  async searchMatches(p, query, signal, playableOnly) {
    const {keyword} = songQuery(query);
    const tracks = await limited(s => p.search(keyword, {signal:s,originalQuery:query}), this.searchTimeoutMs, signal);
    return selectionMatches(query, playableOnly ? tracks.filter(track => track?.playable !== false || (p.builtin && track?.catalogRestricted)) : tracks);
  }

  // Keep the active source with the order so a restart can resume a partially searched request.
  advanceSearch(item, error, states = ['resolving'], candidate) {
    const {order, issue} = item.searchPlan;
    // Only an exact hit may supersede an operator decision. An unrelated
    // fuzzy whole title from a later catalogue must not trigger playback.
    const previous=item.searchPlan.fallback;
    const fallback = previous?.candidates ? previous : candidate?.candidates ? candidate : previous || candidate;
    const firstIssue = issue || (error ? {provider:item.provider, message:error} : null);
    const next = order[order.indexOf(item.provider) + 1];
    if (next) {
      this.setRow(item.seq, {provider:next, status:'received', reason:'',
        searchPlan:{order, issue:firstIssue, fallback}}, states);
      return;
    }
    if (fallback) {
      this.setRow(item.seq, {...fallback, status:fallback.candidates?'choice':'ready', searchPlan:{order},
        reason:fallback.candidates?confirmMatch:''}, states);
      return;
    }
    const target = firstIssue?.provider || order[0];
    const reason = firstIssue
      ? (this.providers.get(target)?.label || target) + '检索未完成：' + firstIssue.message + '。其他来源未找到匹配版本，可重试。'
      : '可用音源中没有匹配的可播放版本。请核对歌名和歌手，或连接音乐平台后重试。';
    this.setRow(item.seq, {provider:target, status:this.builtin?'failed':'choice', candidates:[], choiceSince:null,
      searchPlan:{order, issue:firstIssue}, reason}, states);
  }
  async resolve(item, p, signal) {
    const plan = item.searchPlan;
    try {
      if (plan?.random) {
        const pool = await limited(()=>p.randomSongs.pool(plan.random,this.randomHistory(plan.random),this.rows()),this.searchTimeoutMs,signal);
        if (signal.aborted || this.closed || this.row(item.seq)?.status!=='resolving') return;
        // Re-read the queue after the network wait so simultaneous requests
        // for the same playlist cannot both claim one song.
        const active = this.rows().filter(row=>row.seq!==item.seq);
        const track = p.randomSongs.pick(pool,active,this.randomHistory(plan.random),plan.attempted);
        this.setRow(item.seq,{status:'ready',track,reason:''},['resolving']);
        return;
      }
      const hits = await this.searchMatches(p, item.query, signal, Boolean(item.searchPlan));
      if (signal.aborted || this.closed) return;
      if (hits[0]?.needsChoice) {
        const candidates=hits.map(({needsChoice,...track})=>track);
        if (plan) this.advanceSearch(item,null,['resolving'],{provider:item.provider,candidates});
        else this.setRow(item.seq,{status:'choice',candidates,reason:confirmMatch},['resolving']);
      } else if (hits[0]?.corrected && plan)
        this.advanceSearch(item, null, ['resolving'], {provider:item.provider,track:hits[0]});
      else if (hits.length === 1 || (hits.length && (p.autoSelect || this.builtin)))
        this.setRow(item.seq, { status: 'ready', track: hits[0], reason: '' }, ['resolving']);
      else if (hits.length > 1)
        this.setRow(item.seq, { status: 'choice', candidates: hits, reason: '有多个匹配版本，请选曲' }, [
          'resolving',
        ]);
      else if (item.searchPlan) this.advanceSearch(item);
      else if (p.addTrack && !this.builtin)
        this.setRow(
          item.seq,
          { status: 'choice', candidates: [], reason: '未找到匹配版本。可核对歌名和歌手，检查平台连接后重试，或登记已知歌曲' },
          ['resolving'],
        );
      else this.setRow(item.seq, { status: 'failed', reason: '未找到符合歌名和歌手的版本' }, ['resolving']);
    } catch (err) {
      if (this.closed || signal.aborted) return;
      if (plan?.random) {
        this.setRow(item.seq,{status:'failed',reason:err.name==='TimeoutError'?'随机歌单请求超时':err.message},['resolving']);
      } else if (item.searchPlan) {
        if (unavailable.has(err.code))
          this.hold(p.id, err.message, err.code === 'RATE_LIMIT' ? 15000 : 5000);
        const miss = err.code === 'CATALOG_MISS' || songErrors.has(err.code);
        const detail = err.name === 'TimeoutError' ? '查询超时' : err.message;
        this.advanceSearch(item, miss ? null : detail);
      } else if (this.builtin && (err.code==='CATALOG_MISS' || unavailable.has(err.code))) {
        this.setRow(item.seq,{status:'failed',reason:err.message},['resolving']);
      } else if (err.code === 'CATALOG_MISS') {
        this.setRow(
          item.seq,
          { status: 'choice', candidates: [], reason: err.message || '连接音乐平台后可在原单重新检索' },
          ['resolving'],
        );
      } else if (unavailable.has(err.code)) {
        this.hold(p.id, err.message, err.code === 'RATE_LIMIT' ? 15000 : 5000);
        this.setRow(item.seq, { status: 'received', reason: err.message }, ['resolving']);
      } else if (item.searchTries < 1 && !songErrors.has(err.code)) {
        this.setRow(
          item.seq,
          { status: 'received', searchTries: 1, retryAt: this.now() + 1000, reason: '检索失败，等待重试' },
          ['resolving'],
        );
      } else
        this.setRow(
          item.seq,
          { status: 'failed', reason: err.name === 'TimeoutError' ? '单曲检索超时' : err.message },
          ['resolving'],
        );
    }
  }
  async step() {
    if (this.closed) return;
    if (this.settings.giftMode !== 'free' &&
        this.store.db.prepare('SELECT 1 FROM gift_waiting WHERE deadline<=? LIMIT 1').get(this.now())) {
      this.store.transaction(() => this.gifts.expire());
      this.onChange();
    }
    const rows = this.rows();
    this.scheduleSearches(rows);
    const head = this.store.head();
    if (!head) return;
    const p = this.providers.get(head.provider);
    if (!p) return;
    if (audible.has(head.status)) {
      await this.observe(head, p);
      return;
    }
    if (this.paused) return;
    if (head.status === 'choice') {
      if (head.choiceSince === null) this.setRow(head.seq, { choiceSince: this.now() });
      else if (this.now() - head.choiceSince >= this.choiceMs)
        this.setRow(head.seq, { status: 'skipped', reason: '队首等候选曲超时' }, ['choice']);
      return;
    }
    if (head.status==='ready' && this.builtin && !this.providers.get('local')?.live()) {
      const reason='请在点歌台点击「启用播放」，之后自动连播';
      if (head.reason!==reason) this.setRow(head.seq,{reason},['ready']);
      return;
    }
    if (head.status === 'ready' && !this.blocked(p.id) && !this.blocked('play:' + p.id)) await this.dispatch(head, p);
  }
  retryRandom(item,attemptId) {
    const plan=item.searchPlan;
    if (!plan?.random || plan.attempted.length>=2 || this.row(item.seq)?.attemptId!==attemptId) return false;
    this.snapshotBefore.delete(attemptId);
    this.recovering.delete(item.seq);
    return this.setRow(item.seq, {status:'received',track:null,attemptId:null,attemptAt:null,positionMs:-1,
      searchPlan:{...plan,attempted:[...plan.attempted,item.track.id]},
      reason:'这首无法完整播放，正在重新随机选曲'}, ['starting']);
  }
  canTryQQ(item,p) {
    return this.builtin && p.id==='netease' && item.searchPlan?.order.indexOf('qqmusic')>0 &&
      !this.blocked('qqmusic') && !songQuery(item.query).id && p.hasQQAudio?.();
  }
  async dispatch(item, p) {
    const signal = this.lifetime.signal;
    let pre;
    try {
      const probe = await limited((s) => p.probe({ signal: s }), 3000, signal);
      if (!probe.available) throw new Error(probe.detail || '播放器尚未就绪');
      pre = await limited((s) => p.snapshot({ signal: s }), 3000, signal);
    } catch (err) {
      if (this.closed) return;
      this.hold('play:' + p.id, err.message, 2000);
      this.setRow(item.seq, { reason: err.message }, ['ready']);
      return;
    }
    if (
      this.closed ||
      this.paused ||
      this.store.head()?.seq !== item.seq ||
      this.row(item.seq).status !== 'ready'
    )
      return;
    const attemptId = randomUUID();
    if (
      !this.setRow(
        item.seq,
        {
          status: 'starting',
          attemptId,
          attemptAt: this.now(),
          lastAdvanceAt: this.now(),
          positionMs: -1,
          reason: '',
        },
        ['ready'],
      )
    )
      return;
    this.snapshotBefore.set(attemptId, pre);
    try {
      const checkQQ=this.canTryQQ(item,p);
      const actual=await limited((s) => p.play(item.track, {attemptId,signal:s,autoAdvance:true,
        checkQQ,skipNetease:item.searchPlan?.skipNetease}),8000,signal);
      if (this.builtin && this.row(item.seq)?.attemptId===attemptId) {
        // Keep the original track and provider for playback reports, retries
        // and queue identity. Only the display source changes on fallback.
        const display=actual && actual!==p.id && this.providers.has(actual)
          ? {track:{...item.track,audioProvider:actual}} : {};
        this.setRow(item.seq,{lastAdvanceAt:this.now(),...display},['starting']);
      }
    } catch (err) {
      if (this.closed || this.row(item.seq)?.attemptId !== attemptId || this.row(item.seq).status!=='starting') return;
      if (songErrors.has(err.code) && this.retryRandom(item,attemptId)) return;
      if (this.builtin || songErrors.has(err.code)) {
        this.setRow(item.seq, { status: 'failed', reason: err.name==='TimeoutError'?'音频请求超时，已跳过':err.message,
          ...(err.qqUrl && {track:{...item.track,qqUrl:err.qqUrl}}) }, ['starting']);
        this.snapshotBefore.delete(attemptId);
      } else {
        this.setRow(item.seq, { reason: '派发结果待确认，' + err.message }, ['starting']);
        if (err.code === 'ATTEMPT_CONFLICT') this.recovering.add(item.seq);
        this.pause('播放命令结果待核对，请确认原客户端状态');
      }
    }
  }
  async observe(item, p) {
    // The desktop connector journals each attempt before issuing an OS command.
    // It may fence an unsent ID after a crash; a matching or uncertain handoff always remains in place.
    if (this.recovering.has(item.seq) && p.retireUnsent?.(item.attemptId)) {
      this.recovering.delete(item.seq);
      this.snapshotBefore.delete(item.attemptId);
      this.setRow(
        item.seq,
        {
          status: 'ready',
          attemptId: null,
          attemptAt: null,
          positionMs: -1,
          reason: '已核实上次未派发，保留原排号',
        },
        ['starting'],
      );
      return;
    }
    let snap;
    try {
      snap = await limited((s) => p.snapshot({ signal: s }), 3000, this.lifetime.signal);
    } catch {
      snap = { state: 'unknown' };
    }
    if (
      this.closed ||
      this.row(item.seq)?.attemptId !== item.attemptId ||
      !audible.has(this.row(item.seq)?.status)
    )
      return;
    const matches =
      String(snap?.trackId ?? '') === item.track?.id &&
      (!snap.attemptId || snap.attemptId === item.attemptId);
    const pos = Number.isFinite(snap?.positionMs) ? Math.max(0, Math.floor(snap.positionMs)) : -1;
    const manual = matches && snap.confirmation === 'operator' && snap.attemptId === item.attemptId;
    const automatic = matches && snap.attemptId === item.attemptId && snap.confirmation === 'automatic';
    if (matches && ((automatic && snap.state === 'starting') || (snap.state === 'paused' && (p.pending || this.builtin)))) {
      const reason = snap.detail || (this.builtin?'已暂停播放':'客户端已暂停');
      if (item.reason !== reason || item.status !== 'starting')
        this.setRow(item.seq, {status:'starting',reason,positionMs:-1,lastAdvanceAt:this.now()});
      return;
    }
    if (
      matches &&
      snap.state === 'ended' &&
      (item.status === 'playing' || manual || automatic || (snap.attemptId === item.attemptId && pos > 0))
    ) {
      const reason = manual ? '主播确认播完' : automatic ? snap.detail : '';
      this.setRow(item.seq, { status:'done', reason, positionMs:pos });
      this.snapshotBefore.delete(item.attemptId);
      this.recovering.delete(item.seq);
      return;
    }
    if (matches && snap.state === 'error') {
      if (item.status==='starting' && pos<=0 && this.retryRandom(item,item.attemptId)) return;
      // A valid HTTP probe doesn't guarantee decodable audio. Retry exactly
      // once before the first progress report, with a new attempt and lease check.
      if (item.status==='starting' && item.positionMs<=0 && pos===0 && !item.track.audioProvider &&
          !item.searchPlan?.skipNetease && this.canTryQQ(item,p) && this.providers.get('local')?.live?.()) {
        this.snapshotBefore.delete(item.attemptId);
        this.setRow(item.seq,{status:'ready',attemptId:null,attemptAt:null,positionMs:-1,
          searchPlan:{...item.searchPlan,skipNetease:true},reason:'网易云未能开始播放，正在尝试 QQ 音乐同曲'},['starting']);
        return;
      }
      this.setRow(item.seq, { status: 'failed', reason: snap.detail || '本次播放失败' });
      this.snapshotBefore.delete(item.attemptId);
      return;
    }
    const pre = this.snapshotBefore.get(item.attemptId);
    const fresh =
      !!snap?.attemptId ||
      (pre &&
        (String(pre.trackId) !== item.track?.id || pre.state !== 'playing' || pos < pre.positionMs)) ||
      this.recovering.has(item.seq) ||
      item.status === 'playing';
    if (matches && snap.state === 'playing' && !manual && item.positionMs < 0 && pos >= 0) {
      this.setRow(item.seq, { positionMs: pos });
      return;
    }
    if (manual && item.status === 'playing' && snap.state === 'playing') return;
    if (matches && snap.state === 'playing' && (manual || (fresh && pos > Math.max(item.positionMs, 0)))) {
      this.setRow(item.seq, {
        status: 'playing',
        positionMs: pos,
        lastAdvanceAt: this.now(),
        reason: manual ? '主播已确认播放' : '',
      });
      this.recovering.delete(item.seq);
      return;
    }
    if (matches && snap.state === 'awaiting_operator') {
      const reason = snap.detail || '等待主播核对原客户端的实际播放';
      if (item.status !== 'starting' || item.reason !== reason)
        this.setRow(item.seq, { status: 'starting', positionMs: -1, reason });
      return;
    }
    const since = item.lastAdvanceAt ?? item.attemptAt ?? this.now();
    if (this.now() - since > (item.status === 'playing' ? 25000 : 10000) && !this.paused) {
      this.setRow(item.seq, { reason: '实播曲目或进度待核对' });
      this.pause('播放器状态待核对。请检查原客户端，再继续派歌或跳过当前曲');
    }
  }
  async skip(expectedAttemptId) {
    const row = this.store.head();
    if (!row || !audible.has(row.status) || !expectedAttemptId || row.attemptId !== expectedAttemptId)
      throw problem('播放尝试已改变，请刷新后重试');
    const p = this.providers.get(row.provider);
    await limited((s) => p.stop({ attemptId: row.attemptId, signal: s }), 6500, this.lifetime.signal);
    const snap = await limited((s) => p.snapshot({ signal: s }), 3000, this.lifetime.signal);
    if (!snap || ['playing', 'unknown', 'starting'].includes(snap.state))
      throw problem('尚未确认原客户端停声');
    if (this.row(row.seq)?.attemptId === row.attemptId)
      this.setRow(row.seq, { status: 'skipped', reason: '主播已切歌' }, ['starting', 'playing']);
    this.snapshotBefore.delete(row.attemptId);
    this.recovering.delete(row.seq);
    this.changed();
  }
  async close() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.timer);
    this.lifetime.abort();
    for (const job of this.searches.values()) job.controller.abort();
    await Promise.allSettled([this.working, ...[...this.searches.values()].map((job) => job.promise)]);
    this.store.close();
  }
}
