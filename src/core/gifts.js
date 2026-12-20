import { createHash, randomUUID } from 'node:crypto';

// Keep the immutable receipt history for deduplication. Eligibility is keyed by
// the room and the two authenticated Open Live identities, never by a nickname.
export const giftSchema = `
  CREATE TABLE IF NOT EXISTS gift_ledger (
    id INTEGER PRIMARY KEY, session TEXT NOT NULL, roomId TEXT NOT NULL,
    userId TEXT NOT NULL, username TEXT NOT NULL, type TEXT NOT NULL,
    amount INTEGER NOT NULL CHECK(amount >= 0), at INTEGER NOT NULL,
    seq INTEGER, msgId TEXT, reason TEXT NOT NULL DEFAULT ''
  );
  CREATE UNIQUE INDEX IF NOT EXISTS gift_message ON gift_ledger(roomId,msgId) WHERE msgId IS NOT NULL;
  CREATE INDEX IF NOT EXISTS gift_recent ON gift_ledger(roomId,id);
  CREATE TABLE IF NOT EXISTS gift_waiting (
    key TEXT PRIMARY KEY, userId TEXT NOT NULL, event TEXT NOT NULL, deadline INTEGER NOT NULL
  );
  DROP TRIGGER IF EXISTS settle_gift;
  CREATE TABLE IF NOT EXISTS gift_access (
    roomId TEXT NOT NULL, anchorId TEXT NOT NULL, userId TEXT NOT NULL,
    username TEXT NOT NULL, credited INTEGER NOT NULL CHECK(credited>=0),
    unlockedAt INTEGER, updatedAt INTEGER NOT NULL,
    PRIMARY KEY(roomId,anchorId,userId)
  );
  CREATE INDEX IF NOT EXISTS gift_access_recent ON gift_access(roomId,anchorId,updatedAt);
  CREATE INDEX IF NOT EXISTS gift_access_unlocked ON gift_access(roomId,anchorId,unlockedAt);
  CREATE TABLE IF NOT EXISTS gift_combos (
    roomId TEXT NOT NULL, anchorId TEXT NOT NULL, userId TEXT NOT NULL,
    comboId TEXT NOT NULL, giftId INTEGER NOT NULL, price INTEGER NOT NULL,
    base INTEGER NOT NULL, count INTEGER NOT NULL,
    PRIMARY KEY(roomId,anchorId,userId,comboId)
  );`;

const graceMs = 5000;
const positive = n => Number.isSafeInteger(n) && n > 0;
const identifier = id => typeof id === 'string' && id.length > 0 && id.length <= 512 &&
  !/[\s\x00-\x1f\x7f]/u.test(id) && !/^(?:0+|undefined|null)$/iu.test(id);
const username = event => String(event.username || '观众').slice(0, 60);

// Only use receipts whose paid amount can be established from the event.
function ordinaryGift(data) {
  const box = data.blind_gift;
  return data.paid === true && positive(data.price) && data.r_price === data.price &&
    positive(data.gift_num) && (box == null || (box.status === false && !box.blind_gift_id));
}

export class GiftLedger {
  constructor(engine) {
    this.engine = engine;
    this.store = engine.store;
    this.db = this.store.db;
    this.now = engine.now;
    this.disconnect();
    if (!this.store.setting('giftAccessMigrated', false)) this.store.transaction(() => this.migrate());
  }

  migrate() {
    const settings = this.engine.settings;
    if (['perSong','perLive'].includes(settings.giftMode)) {
      settings.giftMode = 'lifetime';
      this.store.setSetting('settings', settings);
    }
    // Earlier builds only kept the broadcaster for the last session. Preserve
    // exact viewer IDs in their room and bind older receipts on verification.
    this.db.exec(`INSERT INTO gift_access(roomId,anchorId,userId,username,credited,unlockedAt,updatedAt)
      SELECT roomId,'',userId,username,
        SUM(CASE WHEN type='credit' THEN amount ELSE 0 END),
        MIN(at) FILTER (WHERE type='unlock'),MAX(at)
      FROM gift_ledger WHERE type IN ('credit','unlock') AND userId<>''
      GROUP BY roomId,userId`);
    const live = this.current();
    if (identifier(live?.anchorId)) this.bindRoom(live.anchorId);
    this.store.setSetting('giftAccessMigrated', true);
  }

  bindRoom(anchorId) {
    this.db.prepare("UPDATE gift_access SET anchorId=? WHERE roomId=? AND anchorId=''").run(anchorId,this.roomId);
    this.store.setSetting('giftAnchor:' + this.roomId, anchorId);
    this.applyThreshold(this.engine.settings, anchorId);
  }

  applyThreshold({roomId,giftMode,giftPrice}, anchorId = this.store.setting('giftAnchor:' + roomId, '')) {
    if (giftMode !== 'lifetime' || !anchorId) return;
    // Once earned, access survives both a higher threshold and a return to free mode.
    this.db.prepare(`UPDATE gift_access SET unlockedAt=?
      WHERE roomId=? AND anchorId=? AND unlockedAt IS NULL AND credited>=?`)
      .run(this.now(),roomId,anchorId,giftPrice);
  }

  get roomId() { return this.engine.settings.roomId; }
  get verified() { return !!this.anchorId && this.verifiedRoom === this.roomId; }
  disconnect() {
    this.anchorId = null;
    this.verifiedRoom = null;
    this.giftReceived = false;
  }
  current() {
    const live = this.store.setting('giftSession', null);
    return live?.roomId === this.roomId ? live : null;
  }
  record(type, event, { amount = 0, seq = null, msgId = null, reason = '' } = {}) {
    this.db.prepare(`INSERT INTO gift_ledger(session,roomId,userId,username,type,amount,at,seq,msgId,reason)
      VALUES (?,?,?,?,?,?,?,?,?,?)`).run(this.current()?.id || '', this.roomId, event?.userId || '',
        event ? username(event) : '', type, amount, this.now(), seq, msgId, reason);
  }
  end(reason, at = this.now()) {
    this.expire(reason);
    if (this.current()) this.record('end', null, { reason });
    this.store.setSetting('giftSession', null);
    this.giftReceived = false;
    if (this.roomId) {
      const key = 'giftEnd:' + this.roomId;
      this.store.setSetting(key, Math.max(at, this.store.setting(key, 0)));
    }
  }
  settingsChanged(next) {
    const { roomId, giftPrice, giftMode } = this.engine.settings;
    if (roomId !== next.roomId) {
      if (this.current()) this.end('已切换房间');
      this.disconnect();
    } else if (giftPrice !== next.giftPrice || giftMode !== next.giftMode) {
      this.expire('点歌规则已更改，请重新点歌');
    }
    if (roomId !== next.roomId || giftPrice !== next.giftPrice || giftMode !== next.giftMode)
      this.applyThreshold(next);
  }

  // Project game_id changes across reconnects. A broadcast is delimited by
  // LIVE_START / LIVE_END. Only pending requests expire, never eligibility.
  session(at, explicit = false) {
    if (!positive(at) || at > this.now() + 30_000 ||
        at <= this.store.setting('giftEnd:' + this.roomId, 0)) return null;
    const live = this.current();
    if (live && live.anchorId !== this.anchorId) return null;
    if (live && !explicit) return at >= live.startedAt - (live.explicit ? 0 : graceMs) ? live : null;
    if (live && at <= live.startedAt) {
      // An official LIVE_START may trail the first DM. Keep its waiting order,
      // but use the authoritative start time to exclude the previous broadcast.
      if (!live.explicit) {
        live.startedAt = at;
        live.explicit = true;
        this.store.setSetting('giftSession', live);
      }
      return live;
    }
    if (live) this.end('直播间重新开播', at - 1);
    const created = { id: randomUUID(), roomId: this.roomId, anchorId: this.anchorId, startedAt: at, explicit };
    this.store.setSetting('giftSession', created);
    return created;
  }

  receiptAmount(data,credited) {
    if (!ordinaryGift(data)) return 0;
    const combo = data.combo_info;
    if (data.combo_gift == null || data.combo_gift === false) {
      if (combo != null && (typeof combo !== 'object' || Array.isArray(combo) ||
          combo.combo_id || combo.combo_count || combo.combo_base_num || combo.combo_timeout)) return 0;
      const amount = data.price * data.gift_num;
      return positive(credited + amount) ? amount : 0;
    }
    // SEND_GIFT combo_count is cumulative. A later snapshot may repeat the
    // previous total under a fresh msg_id or arrive before an earlier packet.
    if (data.combo_gift !== true || !positive(data.gift_id) || !identifier(combo?.combo_id) ||
        !positive(combo.combo_base_num) || !positive(combo.combo_count)) return 0;
    const {combo_base_num:base,combo_count:count,combo_id:id} = combo;
    if (data.gift_num !== base && data.gift_num !== base * count) return 0;
    const key = [this.roomId,this.anchorId,data.open_id,id];
    const last = this.db.prepare(`SELECT giftId,price,base,count FROM gift_combos
      WHERE roomId=? AND anchorId=? AND userId=? AND comboId=?`).get(...key);
    if (last && (count <= last.count || last.price !== data.price ||
        last.base !== base || last.giftId !== data.gift_id)) return 0;
    const amount = (count - (last?.count ?? 0)) * base * data.price;
    if (!positive(credited + amount)) return 0;
    this.db.prepare(`INSERT INTO gift_combos(roomId,anchorId,userId,comboId,giftId,price,base,count)
      VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(roomId,anchorId,userId,comboId) DO UPDATE SET count=excluded.count`)
      .run(...key,data.gift_id,data.price,base,count);
    return amount;
  }

  // Called only from the authenticated Open Live adapter. Neither page nor log
  // records can supply the connection's broadcaster identity.
  receive({ type, roomId, anchorId, data }) {
    if (roomId !== this.roomId || !roomId) return;
    if (type === 'verified') {
      const live = this.current();
      if (!identifier(anchorId)) return this.disconnect();
      if (live && live.anchorId !== anchorId) this.end('主播身份已变更');
      this.bindRoom(anchorId);
      this.giftReceived = false;
      this.verifiedRoom = roomId;
      this.anchorId = anchorId;
      return;
    }
    if (!this.verified || (typeof data?.room_id !== 'string' && !Number.isSafeInteger(data?.room_id)) ||
        String(data.room_id) !== this.roomId) return;
    const at = positive(data.timestamp) ? data.timestamp * 1000 : 0;
    if (type === 'start' || type === 'end') {
      if (data.open_id && data.open_id !== this.anchorId) return;
      if (type === 'start') {
        this.session(at, true);
      } else {
        const ended = positive(at) && at <= this.now() + 30_000 ? at : this.now();
        if (ended >= (this.current()?.startedAt || 0)) this.end('直播间已下播', ended);
      }
      return;
    }
    if (type !== 'gift' ||
        data.anchor_info?.open_id !== this.anchorId || !identifier(data.open_id) || !identifier(data.msg_id)) return;
    if (this.db.prepare('SELECT 1 FROM gift_ledger WHERE roomId=? AND msgId=?').get(this.roomId, data.msg_id)) return;
    if (!this.session(at)) return;
    const event = { userId: data.open_id, username: data.uname };
    const account = this.account(event.userId);
    const amount = this.receiptAmount(data,account?.credited ?? 0);
    if (!amount) {
      this.record('reject', event, { msgId: data.msg_id, reason: !data.paid ? '非付费礼物' :
        data.combo_gift ? '连击无新增或明细不完整' : '实付金额不明确或礼物类型暂不支持' });
      return;
    }
    this.record('credit', event, { msgId: data.msg_id, amount, reason: String(data.gift_name || '普通礼物').slice(0, 60) });
    const credited = (account?.credited ?? 0) + amount;
    const {giftMode,giftPrice} = this.engine.settings;
    const unlocked = account?.unlockedAt == null && giftMode === 'lifetime' && credited >= giftPrice;
    const now = this.now();
    this.db.prepare(`INSERT INTO gift_access(roomId,anchorId,userId,username,credited,unlockedAt,updatedAt)
      VALUES(?,?,?,?,?,?,?) ON CONFLICT(roomId,anchorId,userId) DO UPDATE SET
      username=excluded.username, credited=excluded.credited, unlockedAt=excluded.unlockedAt, updatedAt=excluded.updatedAt`)
      .run(this.roomId, this.anchorId, event.userId, username(event), credited, unlocked ? now : account?.unlockedAt ?? null, now);
    if (unlocked) this.record('unlock', event, {amount:giftPrice});
    return event.userId;
  }

  account(userId) {
    return this.db.prepare('SELECT credited,unlockedAt,username FROM gift_access WHERE roomId=? AND anchorId=? AND userId=?')
      .get(this.roomId,this.anchorId,userId);
  }

  check(event) {
    if (!identifier(event.userId) || !identifier(event.id)) return { reason: '无法核验官方用户或消息身份' };
    if (this.anchorId === event.userId) return {};
    if (!this.session(event.timestamp)) return { reason: '弹幕不属于当前直播场次' };
    const account = this.account(event.userId);
    // A verified viewer who tried to request without a receipt should also
    // be searchable. Never create viewer profiles from regular chat or logs.
    if (!account) {
      this.db.prepare(`INSERT INTO gift_access(roomId,anchorId,userId,username,credited,updatedAt)
        VALUES(?,?,?,?,0,?)`).run(this.roomId,this.anchorId,event.userId,username(event),this.now());
    } else if (event.username && username(event) !== account.username) {
      this.db.prepare('UPDATE gift_access SET username=?,updatedAt=? WHERE roomId=? AND anchorId=? AND userId=?')
        .run(username(event),this.now(),this.roomId,this.anchorId,event.userId);
    }
    if (account?.unlockedAt != null) return {};
    return { waiting:true, reason:'尚未达到永久点歌门槛，等待礼物到账' };
  }

  wait(key, event) {
    const counts = this.db.prepare('SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE userId=?) AS own FROM gift_waiting')
      .get(event.userId);
    if (counts.total >= 200 || counts.own >= this.engine.settings.perUserLimit) return false;
    this.db.prepare('INSERT INTO gift_waiting(key,userId,event,deadline) VALUES(?,?,?,?)')
      .run(key, event.userId, JSON.stringify(event), this.now() + graceMs);
    return true;
  }
  expire(reason) {
    const rows = reason ? this.db.prepare('SELECT * FROM gift_waiting').all()
      : this.db.prepare('SELECT * FROM gift_waiting WHERE deadline<=?').all(this.now());
    for (const row of rows) {
      const why = reason || '尚未解锁永久点歌，请确认累计电池数后重新点歌';
      this.record('reject', JSON.parse(row.event), { reason: why });
      this.db.prepare('INSERT INTO seen(key,seq,reason,createdAt) VALUES(?,NULL,?,?)').run(row.key, why, this.now());
      this.db.prepare('DELETE FROM gift_waiting WHERE key=?').run(row.key);
    }
  }
  retry(userId, admit) {
    this.expire();
    const rows = this.db.prepare('SELECT * FROM gift_waiting WHERE userId=? ORDER BY rowid').all(userId);
    for (const row of rows) {
      const result = admit(JSON.parse(row.event));
      if (result.waiting) break;
      this.db.prepare('DELETE FROM gift_waiting WHERE key=?').run(row.key);
    }
  }

  accountPage({q = '', filter = 'all', page = 1}) {
    const anchorId = this.anchorId || this.store.setting('giftAnchor:' + this.roomId, '');
    const {giftMode,giftPrice} = this.engine.settings;
    const params = [this.roomId,anchorId];
    let where = ' WHERE roomId=? AND anchorId=?';
    if (q.trim()) {
      where += ' AND instr(lower(username),lower(?))>0';
      params.push(q.trim());
    }
    if (filter === 'unlocked') where += ' AND unlockedAt IS NOT NULL';
    if (filter === 'locked') where += ' AND unlockedAt IS NULL';
    const {total} = this.db.prepare('SELECT count(*) AS total FROM gift_access' + where).get(...params);
    const pages = Math.max(1, Math.ceil(total/20));
    const current = Math.min(pages, Number(page));
    const accounts = this.db.prepare('SELECT userId,username,credited,unlockedAt FROM gift_access' + where +
      ' ORDER BY updatedAt DESC,rowid DESC LIMIT 20 OFFSET ?').all(...params, (current-1)*20)
      .map(({userId,username,credited,unlockedAt}) => {
        const unlocked = unlockedAt != null, host = userId === anchorId;
        const tag = createHash('sha256').update(JSON.stringify([this.roomId,anchorId,userId])).digest('hex').slice(0,8);
        return {username,tag,credited,unlocked,unlockedAt,host,allowed:host || giftMode==='free' || unlocked,
          remaining:host || unlocked ? 0 : Math.max(0,giftPrice-credited)};
      });
    return {roomId:this.roomId,accounts,total,pages,page:current};
  }

  publicView() {
    const { giftMode: mode, giftPrice: price } = this.engine.settings;
    return { mode, price, active: !!this.current(), verified: this.verified, giftReceived: this.giftReceived };
  }
  view() {
    const live = this.current();
    const anchorId = this.anchorId || this.store.setting('giftAnchor:' + this.roomId, '');
    const accounts = this.db.prepare(`SELECT username,credited,unlockedAt FROM gift_access
      WHERE roomId=? AND anchorId=? AND credited>0 ORDER BY updatedAt DESC,rowid DESC LIMIT 20`).all(this.roomId,anchorId)
      .map(row => ({...row,unlocked:row.unlockedAt != null}));
    const {unlockedCount} = this.db.prepare(`SELECT COUNT(*) AS unlockedCount FROM gift_access
      WHERE roomId=? AND anchorId=? AND unlockedAt IS NOT NULL`).get(this.roomId,anchorId);
    const transactions = this.db.prepare(`SELECT at,type,username,amount,seq,reason FROM gift_ledger
      WHERE roomId=? ORDER BY id DESC LIMIT 20`).all(this.roomId);
    const { waiting } = this.db.prepare('SELECT COUNT(*) AS waiting FROM gift_waiting').get();
    return { ...this.publicView(), perUserLimit: this.engine.settings.perUserLimit,
      roomId: this.roomId, startedAt: live?.startedAt ?? null,
      waiting, unlockedCount, accounts, transactions };
  }
}
