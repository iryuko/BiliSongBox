import { DatabaseSync } from 'node:sqlite';

const waiting = "'received','resolving','choice','ready','starting','playing'";
const playOrder = "(status IN ('starting','playing')) DESC, COALESCE(playOrder,seq), seq";
const activeByPlayOrder = `SELECT * FROM requests WHERE status IN (${waiting}) ORDER BY ${playOrder}`;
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
  constructor(dbPath) {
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
      if (this.db.prepare('PRAGMA user_version').get().user_version === 0)
        this.db.exec('PRAGMA user_version=1');
    });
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
  history() {
    return this.db
      .prepare('SELECT * FROM requests WHERE status NOT IN (' + waiting + ') ORDER BY seq DESC LIMIT 30')
      .all()
      .map(unpack);
  }
  update(seq, fields, states) {
    const keys = Object.keys(fields);
    if (!keys.length || keys.some((key) => !editable.has(key))) throw new Error('未知队列字段');
    const values = keys.map((key) =>
      jsonFields.has(key) && fields[key] !== null ? JSON.stringify(fields[key]) : fields[key],
    );
    const clause = states ? ' AND status IN (' + states.map(() => '?').join(',') + ')' : '';
    return (
      this.db
        .prepare('UPDATE requests SET ' + keys.map((key) => key + '=?').join(',') + ' WHERE seq=?' + clause)
        .run(...values, seq, ...(states || [])).changes > 0
    );
  }
  close() {
    this.db.close();
  }
}
