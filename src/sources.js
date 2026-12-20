import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { problem } from './core/queue.js';
import { positiveInt64 } from './sources/messages.js';
import { roomGrant } from './connections.js';

const modes = ['logtail', 'openlive'];
const credentialFields = {
  BILI_APP_ID: 'appId', BILI_ACCESS_KEY_ID: 'accessKeyId',
  BILI_ACCESS_KEY_SECRET: 'accessKeySecret', BILI_IDENTITY_CODE: 'identityCode',
};
const labels = { roomId: '直播间房号', logPath: '弹幕日志路径', BILI_APP_ID: '项目 ID',
  BILI_ACCESS_KEY_ID: 'Access Key ID', BILI_ACCESS_KEY_SECRET: '签名密钥', BILI_IDENTITY_CODE: '主播身份码' };

async function adapter(mode, options) {
  if (mode === 'logtail') return new (await import('./sources/logtail.js')).LogTailSource(options);
  return new (await import('./sources/openlive.js')).OpenLiveSource(options);
}
function binding(mode, settings, env) {
  const config = { roomId: String(settings.roomId ?? '').trim() };
  const missing = [];
  let issue;
  if (!config.roomId) missing.push('roomId');
  else {
    try { config.roomId = positiveInt64(settings.roomId, '房间号'); }
    catch { issue = '请填写有效的直播间数字房号'; }
  }
  if (mode === 'logtail') {
    const file = String(settings.logPath ?? '').trim();
    config.path = file && path.normalize(file);
    if (!file) missing.push('logPath');
    else if (!path.isAbsolute(file)) issue = '请选择日志文件的完整路径';
  } else {
    const managed = roomGrant(env, config.roomId);
    if (managed) {
      Object.assign(config,managed);
      if (!managed.identityCode) missing.push('BILI_IDENTITY_CODE');
    } else for (const [key, field] of Object.entries(credentialFields)) {
      config[field] = String(env[key] ?? '').trim();
      if (!config[field]) missing.push(key);
    }
  }
  const state = { mode, roomId: config.roomId, missing, lastEventAt: null, probe: null,
    status: issue ? 'error' : missing.length ? 'unconfigured' : 'connecting',
    detail: issue || (missing.length ? '待填写' + missing.map(key => labels[key]).join('、') : '正在连接') };
  if (mode === 'logtail') state.mirroredEvents = 0;
  return { config, state };
}
function checkMode(mode) {
  if (mode !== undefined && !modes.includes(mode)) throw problem('请选择日志或官方输入', 400);
}
function sameConfig(old, next) {
  return old && Object.keys(next).every(key => old[key] === next[key]);
}
async function stop(slot) {
  await slot?.adapter?.stop();
  await slot?.started;
}

export class SourceManager {
  #slots = {};
  #jobs = { logtail: Promise.resolve(), openlive: Promise.resolve() };
  #closing;

  constructor({ engine, env = process.env, makeAdapter = adapter, onChange = () => {} }) {
    this.engine = engine;
    this.env = env;
    this.makeAdapter = makeAdapter;
    this.onChange = onChange;
  }
  restore(settings) {
    return this.#apply(settings, [], true);
  }
  configure(settings, { force } = {}) {
    checkMode(force);
    return this.#apply(settings, force ? [force] : [], false);
  }
  reconnect(settings, mode) {
    checkMode(mode);
    return this.#apply(settings, mode ? [mode] : modes, false);
  }
  async #apply(settings, forced, restoring) {
    if (this.#closing) throw problem('来源服务已关闭');
    const tasks = modes.map(mode => this.#replace(mode, binding(mode, settings, this.env), forced.includes(mode), restoring));
    this.onChange();
    await Promise.all(tasks);
    return this.view();
  }
  #replace(mode, slot, force, restoring) {
    const old = this.#slots[mode];
    const unchanged = sameConfig(old?.config, slot.config);
    if (unchanged && !force) return old.ready;
    // Setting the new slot fences the previous reader before waiting for any network or file I/O.
    this.#slots[mode] = slot;
    if (mode === 'openlive') this.engine.gifts?.disconnect();
    clearTimeout(old?.timer);
    const current = () => this.#slots[mode] === slot;
    const failed = () => {
      if (!current()) return;
      slot.state.status = 'error';
      if (mode === 'openlive') this.engine.gifts?.disconnect();
      slot.state.detail = mode === 'openlive' ? '官方输入启动失败，请检查项目凭据后重连' : '日志输入启动失败，请检查文件路径后重连';
      this.onChange();
    };
    let checkpoints;
    if (mode === 'logtail') {
      try { checkpoints = this.#logCheckpoints(slot, current, restoring || unchanged); }
      catch { slot.state.status = 'error'; slot.state.detail = '无法保存日志绑定，请检查本地存储后重连'; }
    }
    const task = this.#jobs[mode].then(async () => {
      await stop(old);
      if (!current() || slot.state.status !== 'connecting') return;
      const options = {
        ...slot.config,
        ...checkpoints,
        onStatus: changes => {
          if (!current()) return;
          Object.assign(slot.state, changes);
          if (mode === 'openlive' && !this.#officialConnected(slot.config.roomId))
            this.engine.gifts?.disconnect();
          this.onChange();
        },
        onEvent: (event, cursor, exactIdentity = true) => {
          if (!current() || ['stopped', 'error'].includes(slot.state.status)) return;
          if (String(event.roomId) !== slot.config.roomId) { checkpoints?.saveCheckpoint(cursor); return; }
          if (mode === 'openlive' && !this.#officialConnected(slot.config.roomId)) return;
          const probe = slot.state.probe;
          const now = Date.now();
          if (probe?.status === 'waiting' && now <= probe.expiresAt && event.text === probe.phrase) {
            checkpoints?.saveCheckpoint(cursor);
            clearTimeout(slot.timer);
            slot.state.probe = { ...probe, status: 'verified', at: now };
          } else if (mode === 'logtail' && event.idKind === 'local' && this.#officialConnected(slot.config.roomId)) {
            checkpoints?.saveCheckpoint(cursor);
            slot.state.mirroredEvents++;
          } else {
            this.engine.accept(event, cursor, { official: mode === 'openlive' && exactIdentity === true });
          }
          slot.state.lastEventAt = now;
        },
      };
      if (mode === 'openlive') options.onOfficial = message => {
        if (!current() || message.roomId !== slot.config.roomId || !this.#officialConnected(slot.config.roomId)) return;
        this.engine.receiveOfficial?.(message);
      };
      slot.adapter = await this.makeAdapter(mode, options);
      if (!current()) return;
      slot.started = Promise.resolve(slot.adapter.start()).catch(failed);
    }).catch(failed);
    // Start/stop are independent: a pending start can need stop() to resolve. Each lane owns its own chain.
    this.#jobs[mode] = task;
    slot.ready = task.then(() => mode === 'logtail' ? slot.started : undefined);
    return slot.ready;
  }
  #logCheckpoints(slot, current, resume) {
    const { roomId, path: file } = slot.config;
    const owner = JSON.stringify([roomId, file]);
    const store = this.engine.store;
    let pending = false;
    if (store) {
      const previous = store.setting('logCursorBinding', undefined);
      if (previous !== undefined) resume &&= previous === owner;
      else {
        const legacy = store.setting('verifiedSource', undefined);
        if (legacy !== undefined) resume &&= legacy?.sourceMode === 'logtail' && String(legacy.roomId) === roomId
          && path.normalize(legacy.logPath || '.') === file;
      }
      // Clear ownership on reconfiguration even if the new path is unavailable across a restart.
      const keep = slot.state.status === 'connecting' && resume ? owner : '';
      if (previous !== keep) store.setSetting('logCursorBinding', keep);
      pending = !keep;
    }
    return {
      resetCheckpoint: !resume,
      getCheckpoint: key => current() ? this.engine.checkpoint(key) : null,
      saveCheckpoint: cursor => {
        if (!cursor || !current()) return;
        if (!pending) { this.engine.saveCheckpoint(cursor); return; }
        // This first checkpoint, taken at EOF, is the start of the new binding.
        store.transaction(() => {
          this.engine.saveCheckpoint(cursor);
          store.setSetting('logCursorBinding', owner);
        });
        pending = false;
      },
    };
  }
  #officialConnected(roomId) {
    const state = this.#slots.openlive?.state;
    return state?.roomId === roomId && (state.status === 'connected' || (state.status === 'degraded' && !!state.authenticatedAt));
  }
  coverage(roomId) {
    const room = String(roomId || '');
    if (this.#officialConnected(room)) return 'openlive';
    const log = this.#slots.logtail?.state;
    if (log?.roomId === room && log.status === 'connected' && log.filePresent !== false) {
      const liveAt = Object.hasOwn(log, 'lastLiveAt') ? log.lastLiveAt : log.lastEventAt;
      if (liveAt && Date.now() - liveAt <= 120_000) return 'logtail';
    }
    return null;
  }
  probe(mode) {
    checkMode(mode);
    const available = key => this.#slots[key] && !['unconfigured', 'stopped', 'error'].includes(this.#slots[key].state.status);
    const selected = mode ?? modes.find(available);
    if (!available(selected)) throw problem('请先配置可接收弹幕的来源');
    const slot = this.#slots[selected];
    const current = slot.state.probe;
    if (current?.status === 'waiting' && current.expiresAt > Date.now()) return { ...current };
    clearTimeout(slot.timer);
    const probe = { phrase: '验歌 ' + randomBytes(4).toString('hex').toUpperCase(), mode: selected,
      status: 'waiting', expiresAt: Date.now() + 60_000 };
    slot.state.probe = probe;
    slot.timer = setTimeout(() => {
      if (this.#slots[selected] !== slot || slot.state.probe !== probe) return;
      slot.state.probe = { ...probe, status: 'expired' };
      this.onChange();
    }, 60_000);
    slot.timer.unref();
    this.onChange();
    return { ...probe };
  }
  view() {
    const channels = {};
    for (const mode of modes) {
      const state = this.#slots[mode]?.state ?? binding(mode, {}, this.env).state;
      channels[mode] = { ...state, missing: [...state.missing], probe: state.probe && { ...state.probe } };
    }
    const roomId = channels.logtail.roomId || channels.openlive.roomId;
    const mode = this.coverage(roomId);
    return { channels, coverage: mode ? { mode, roomId } : null };
  }
  close() {
    if (this.#closing) return this.#closing;
    const slots = this.#slots;
    this.#slots = {};
    this.engine.gifts?.disconnect();
    this.#closing = Promise.all(modes.map(async mode => {
      const slot = slots[mode];
      clearTimeout(slot?.timer);
      await this.#jobs[mode];
      await stop(slot);
    }));
    return this.#closing;
  }
}
