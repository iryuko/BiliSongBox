import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { parseCommand, problem } from './core/queue.js';

const secret = () => randomBytes(32).toString('base64url');
const digest = (text) => createHash('sha256').update(text).digest();
const identifier = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max;
const detail = {
  unpaired: '请将本机浏览器扩展与这个直播间配对',
  'waiting-page': '已配对，等候打开目标直播间网页',
  'page-connected': '已连接直播间网页，正在识别弹幕列表',
  listening: '已识别弹幕列表，等候观众新发的点歌',
  standby: '同房间的主来源正在接单，网页在旁监听',
  disconnected: '暂未收到直播间网页心跳，请检查浏览器标签页',
};

function readBatch(body, provider) {
  const { events = [], batchNo } = body;
  if (!Array.isArray(events) || events.length > 16 ||
      (events.length ? !Number.isSafeInteger(batchNo) || batchNo < 1 : batchNo !== undefined))
    throw problem('网页点歌批次无效', 400);
  return events.map((item) => {
    if (!item || !identifier(item.id, 160) || !parseCommand(item.text, provider) ||
        (item.username !== undefined && (typeof item.username !== 'string' || item.username.length > 60)) ||
        (item.userId !== undefined && (typeof item.userId !== 'string' || item.userId.length > 128)))
      throw problem('请只提交网页中新收到的普通点歌', 400);
    const shared = item.platformMessageId;
    const platformId = typeof shared === 'string' && /^[A-Za-z0-9][\w.:-]{0,127}$/.test(shared) &&
      !/^(?:[0-]+|undefined|null|none|nan|false)$/i.test(shared);
    return { id: platformId ? shared : 'browser:' + item.id, text: item.text,
      username: item.username || '观众', userId: item.userId || '' };
  });
}

export class BrowserRoom {
  constructor({ engine, coverage = () => null, onChange = () => {}, now = Date.now, leaseMs = 75000 }) {
    this.engine = engine;
    this.coverage = coverage;
    this.onChange = onChange;
    this.now = now;
    this.leaseMs = leaseMs;
    this.reset();
  }
  reset() {
    this.page = null;
    this.lastSeenAt = null;
    this.lastEventAt = null;
    this.lastAcceptedAt = null;
  }
  binding() {
    const saved = this.engine.store.setting('browserRoomPair', null);
    return saved?.roomId === this.engine.settings.roomId ? saved : null;
  }
  pair() {
    const roomId = this.engine.settings.roomId;
    if (!/^[1-9]\d{0,18}$/.test(roomId)) throw problem('请先保存直播间的数字房间号', 400);
    const token = secret();
    this.engine.store.setSetting('browserRoomPair', { roomId, hash: digest(token).toString('hex') });
    this.reset();
    this.onChange();
    return { token, roomId };
  }
  unpair() {
    this.engine.store.setSetting('browserRoomPair', null);
    this.reset();
    this.onChange();
    return this.view();
  }
  covered(roomId) {
    const source = this.coverage(roomId) || null;
    if (this.page && this.page.coveredBy !== source) {
      // A batch observed on the old side of the cutover must never become a fallback order.
      Object.assign(this.page, { lease: secret(), ack: 0, receipt: null, coveredBy: source, lastOrder: null });
    }
    return source;
  }
  view() {
    const roomId = this.engine.settings.roomId || '';
    const paired = !!this.binding();
    const coveredBy = paired ? this.covered(roomId) : null;
    const online = !!(paired && this.page && this.now() - this.lastSeenAt <= this.leaseMs);
    const panelReady = online && this.page.panelReady;
    let status = 'unpaired';
    if (paired) {
      if (this.lastSeenAt === null) status = 'waiting-page';
      else if (!online) status = 'disconnected';
      else if (!panelReady) status = 'page-connected';
      else if (coveredBy) status = 'standby';
      else status = this.page.lastOrder?.accepted ? 'receiving' : 'listening';
    }
    const lastOrder = panelReady && !coveredBy ? this.page.lastOrder : null;
    return { mode: 'browser', status, detail: lastOrder?.message || detail[status], lastOrder, roomId, paired, panelReady, coveredBy,
      lastSeenAt: paired ? this.lastSeenAt : null, lastEventAt: paired ? this.lastEventAt : null,
      lastAcceptedAt: paired ? this.lastAcceptedAt : null };
  }
  receive(authorization, body) {
    const pair = this.binding();
    const bearer = typeof authorization === 'string' && /^Bearer ([\w-]{43})$/.exec(authorization);
    if (!pair || !bearer || !timingSafeEqual(digest(bearer[1]), Buffer.from(pair.hash, 'hex')))
      throw problem('请重新配对本机直播间网页扩展', 403);
    if (!body || body.roomId !== pair.roomId) throw problem('网页房号与当前配对房间不符');
    const { sessionId, panelReady, lease, batchNo, release } = body;
    if (!identifier(sessionId, 96) || typeof panelReady !== 'boolean' ||
        (lease != null && !identifier(lease, 128)) || (release !== undefined && typeof release !== 'boolean'))
      throw problem('网页会话或弹幕面板状态无效', 400);
    const events = readBatch(body, this.engine.settings.defaultProvider);
    if (events.length && (!panelReady || release)) throw problem('请先识别弹幕列表', 400);
    const coveredBy = this.covered(pair.roomId);
    const now = this.now();
    const owned = this.page?.sessionId === sessionId;
    if ((lease || events.length || release) && (!owned || lease !== this.page?.lease))
      throw problem('网页接单会话已交接，请重新连接');
    if (release) {
      this.page = null;
      this.onChange();
      return { ok: true, active: false, lease: null, ack: 0, coveredBy };
    }
    if (!owned) {
      if (this.page && now - this.lastSeenAt <= this.leaseMs && (this.page.panelReady || !panelReady))
        return { ok: true, active: false, lease: null, ack: 0, coveredBy };
      this.page = { sessionId, lease: secret(), ack: 0, receipt: null, panelReady, coveredBy, lastOrder:null };
    }
    const page = this.page;
    if (events.length) {
      const key = digest(JSON.stringify(events)).toString('hex');
      if (batchNo === page.ack && page.receipt !== key) throw problem('此批次已用于其他弹幕');
      if (batchNo !== page.ack && batchNo !== page.ack + 1) throw problem('网页点歌批次顺序已改变');
      if (batchNo === page.ack + 1) {
        if (!coveredBy) {
          for (const event of events) {
            const result = this.engine.accept({ ...event, roomId: pair.roomId });
            const accepted = !result.duplicate && !result.ignored;
            if (accepted) this.lastAcceptedAt = now;
            const outcome = result.ignored ? '未入队 · ' + result.reason
              : result.duplicate ? '重复弹幕，原排号 #' + result.seq : '已入队 #' + result.seq;
            const title = parseCommand(event.text).query;
            page.lastOrder = {accepted, message:new Date(now).toTimeString().slice(0,8) + ' · 「' + title + '」' + outcome};
          }
        }
        this.lastEventAt = now;
        page.ack = batchNo;
        page.receipt = key;
      }
    }
    page.panelReady = panelReady;
    this.lastSeenAt = now;
    this.onChange();
    return { ok: true, active: true, lease: page.lease, ack: page.ack, coveredBy };
  }
}
