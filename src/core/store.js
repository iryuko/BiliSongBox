import { DatabaseSync } from 'node:sqlite';
import { giftSchema } from './gifts.js';

const waiting = "'received','resolving','choice','ready','starting','playing'";
const playOrder = "(status IN ('starting','playing')) DESC, COALESCE(playOrder,seq), seq";
const activeByPlayOrder = `SELECT * FROM requests WHERE status IN (${waiting}) ORDER BY ${playOrder}`;
const historyLimit = 30;
const cleanupInterval = 100;
const replayWindowMs = 30 * 86400000;
const editable = new Set([
  'provider',
  'searchPlan',
  'status',
  'reason',
  'track',
  'candidates',
  'attemptId',
  'attemptAt',
  'lastAdvanceAt',
  'positionMs',
  'choiceSince',
  'retryAt',
  'searchTries',
]);
const jsonFields = new Set(['track', 'candidates', 'searchPlan']);

function unpack(row) {
  if (!row) return null;
  row.track = row.track ? JSON.parse(row.track) : null;
  row.candidates = JSON.parse(row.candidates);
  row.searchPlan = row.searchPlan ? JSON.parse(row.searchPlan) : null;
  row.title = row.track?.title || '';
  row.artist = row.track?.artist || '';
  return row;
}

export class Store {
  constructor(dbPath, now = Date.now) {
    this.now = now;
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`PRAGMA journal_mode=WAL;
      PRAGMA busy_timeout=3000;
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS checkpoints (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS requests (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, requestId TEXT UNIQUE NOT NULL, eventKey TEXT UNIQUE NOT NULL,
        query TEXT NOT NULL, provider TEXT NOT NULL, requestedBy TEXT NOT NULL, userId TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'received', reason TEXT NOT NULL DEFAULT '',
        track TEXT, candidates TEXT NOT NULL DEFAULT '[]', attemptId TEXT, attemptAt INTEGER, lastAdvanceAt INTEGER,
        positionMs INTEGER NOT NULL DEFAULT -1, choiceSince INTEGER, retryAt INTEGER NOT NULL DEFAULT 0,
        searchTries INTEGER NOT NULL DEFAULT 0, createdAt INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS requests_status_seq ON requests(status,seq);
      CREATE TABLE IF NOT EXISTS seen (key TEXT PRIMARY KEY, seq INTEGER, reason TEXT, createdAt INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS commands (id TEXT PRIMARY KEY, result TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS playback_history (
        seq INTEGER PRIMARY KEY, playedAt INTEGER NOT NULL, provider TEXT NOT NULL,
        status TEXT NOT NULL, heard INTEGER NOT NULL, random INTEGER NOT NULL, track TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS trace (
        id INTEGER PRIMARY KEY, requestId TEXT NOT NULL, at INTEGER NOT NULL, status TEXT, reason TEXT
      );
      CREATE INDEX IF NOT EXISTS trace_request ON trace(requestId,id);
      CREATE TRIGGER IF NOT EXISTS trace_new AFTER INSERT ON requests BEGIN
        INSERT INTO trace(requestId,at,status,reason) VALUES (new.requestId,new.createdAt,new.status,new.reason);
      END;
      CREATE TRIGGER IF NOT EXISTS trace_state AFTER UPDATE OF status,reason ON requests
        WHEN new.status <> old.status OR new.reason <> old.reason BEGIN
        INSERT INTO trace(requestId,at,status,reason) VALUES (new.requestId,CAST(unixepoch('subsec')*1000 AS INTEGER),new.status,new.reason);
      END;`);
    this.transaction(() => {
      const columns = this.db.prepare('PRAGMA table_info(requests)').all();
      if (!columns.some((column) => column.name === 'playOrder'))
        this.db.exec('ALTER TABLE requests ADD COLUMN playOrder INTEGER');
      if (!columns.some((column) => column.name === 'searchPlan'))
        this.db.exec('ALTER TABLE requests ADD COLUMN searchPlan TEXT');
      this.db.exec(`CREATE INDEX IF NOT EXISTS requests_active_order
          ON requests(${playOrder}) WHERE status IN (${waiting});
        CREATE TABLE IF NOT EXISTS queue_moves (
          requestId TEXT PRIMARY KEY, seq INTEGER NOT NULL, direction TEXT NOT NULL, neighborSeq INTEGER NOT NULL
        );`);
      this.db.exec(giftSchema);
      if (this.db.prepare('PRAGMA user_version').get().user_version === 0)
        this.db.exec('PRAGMA user_version=1');
    });
    this.cleanupIfDue();
  }
  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }
  setting(key, fallback) {
    const found = this.db.prepare('SELECT value FROM settings WHERE key=?').get(key);
    return found ? JSON.parse(found.value) : fallback;
  }
  setSetting(key, value) {
    this.db
      .prepare('INSERT OR REPLACE INTO settings(key,value) VALUES (?,?)')
      .run(key, JSON.stringify(value));
  }
  saveCheckpoint(cursor) {
    if (cursor)
      this.db
        .prepare('INSERT OR REPLACE INTO checkpoints(key,value) VALUES (?,?)')
        .run(cursor.key, JSON.stringify(cursor));
  }
  checkpoint(key) {
    const row = this.db.prepare('SELECT value FROM checkpoints WHERE key=?').get(key);
    return row ? JSON.parse(row.value) : null;
  }
  row(seq) {
    return unpack(this.db.prepare('SELECT * FROM requests WHERE seq=?').get(seq));
  }
  active() {
    return this.db.prepare(activeByPlayOrder).all().map(unpack);
  }
  head() {
    return unpack(this.db.prepare(activeByPlayOrder + ' LIMIT 1').get());
  }
  moveWithin(rows, from, to) {
    const first = Math.min(from, to);
    const affected = rows.slice(first, Math.max(from, to) + 1);
    // Reuse existing positions. A new receipt's seq always comes after every assigned position.
    const positions = affected.map((row) => row.playOrder ?? row.seq);
    const [moved] = affected.splice(from - first, 1);
    affected.splice(to - first, 0, moved);
    const write = this.db.prepare('UPDATE requests SET playOrder=? WHERE seq=?');
    affected.forEach((row, index) => write.run(positions[index], row.seq));
  }
  playbackRows(limit,includeSkips) {
    return this.db.prepare(`SELECT * FROM (
        SELECT seq,COALESCE(attemptAt,createdAt) AS playedAt,provider,status,positionMs>0 AS heard,
          json_type(searchPlan,'$.random') IS NOT NULL AS random,track
        FROM requests WHERE track IS NOT NULL AND status IN ('done','skipped')
        UNION ALL
        SELECT seq,playedAt,provider,status,heard,random,track FROM playback_history
      ) WHERE status='done' OR heard OR ? ORDER BY playedAt DESC,seq DESC LIMIT ?`)
      .all(Number(includeSkips),limit);
  }
  recentlyPlayed(limit,includeSkips=false) {
    if (!limit) return [];
    return this.playbackRows(limit,includeSkips)
      .map(({provider,track,status,random})=>({provider,track:JSON.parse(track),status,random}));
  }
  cleanupIfDue() {
    // Count persisted completions, including those made by older builds.
    // Retained rows from the previous sweep must not count twice.
    const completed = () => this.db.prepare("SELECT count(*) AS n FROM requests WHERE status='done'").get().n;
    try {
      const count = completed() - this.setting('cleanupBaseline',0);
      this.historyCleanup = {count,interval:cleanupInterval,keep:historyLimit};
      if (count < cleanupInterval) return;
      this.transaction(() => {
        // Unheard skips count for roaming but not for regular playlists.
        // Preserve both windows, even if a long run of skips separates them.
        const recent = [...this.playbackRows(200,true), ...this.playbackRows(30,false)];
        const {seq} = this.db.prepare(`SELECT seq FROM requests WHERE status NOT IN (${waiting})
          ORDER BY seq DESC LIMIT 1 OFFSET ?`).get(historyLimit);
        const expired = "status IN ('done','skipped','cancelled','failed') AND seq<=?";
        this.db.prepare(`DELETE FROM trace WHERE requestId IN (SELECT requestId FROM requests WHERE ${expired})`).run(seq);
        this.db.prepare(`DELETE FROM queue_moves WHERE seq IN (SELECT seq FROM requests WHERE ${expired})`).run(seq);
        this.db.prepare(`DELETE FROM requests WHERE ${expired}`).run(seq);
        this.db.exec('DELETE FROM playback_history');
        const retained = new Set(this.db.prepare("SELECT seq FROM requests WHERE status IN ('done','skipped')").all().map(r=>r.seq));
        const save = this.db.prepare(`INSERT INTO playback_history
          (seq,playedAt,provider,status,heard,random,track) VALUES (?,?,?,?,?,?,?)`);
        for (const row of recent) {
          if (retained.has(row.seq)) continue;
          const {id,title,artist,roamSource} = JSON.parse(row.track);
          save.run(row.seq,row.playedAt,row.provider,row.status,row.heard,row.random,
            JSON.stringify({id,title,artist,roamSource}));
          retained.add(row.seq);
        }
        // Keep active and visible receipts regardless of age, and keep
        // recent receipts even after removing their detailed tasks.
        this.db.prepare(`DELETE FROM seen WHERE createdAt < ?
          AND (seq IS NULL OR NOT EXISTS (SELECT 1 FROM requests WHERE requests.seq=seen.seq))`)
          .run(this.now()-replayWindowMs);
        this.setSetting('cleanupBaseline',completed());
      });
      this.historyCleanup.count = 0;
    } catch (error) {
      // Completion has already committed. Retry without interrupting playback.
      this.historyCleanup = {retry:true};
      console.warn('点歌记录自动清理未完成，下次播完或启动时重试。',error.code);
    }
  }
  history() {
    return this.db
      .prepare('SELECT * FROM requests WHERE status NOT IN (' + waiting + ') ORDER BY seq DESC LIMIT ?')
      .all(historyLimit)
      .map(unpack);
  }
  update(seq, fields, states) {
    const keys = Object.keys(fields);
    if (!keys.length || keys.some((key) => !editable.has(key))) throw new Error('未知队列字段');
    const values = keys.map((key) =>
      jsonFields.has(key) && fields[key] !== null ? JSON.stringify(fields[key]) : fields[key],
    );
    const clause = states ? ' AND status IN (' + states.map(() => '?').join(',') + ')' : '';
    const changed = this.db
      .prepare('UPDATE requests SET ' + keys.map((key) => key + '=?').join(',') + ' WHERE seq=?' + clause)
      .run(...values, seq, ...(states || [])).changes > 0;
    if (changed && fields.status==='done') this.cleanupIfDue();
    return changed;
  }
  close() {
    this.db.close();
  }
}
