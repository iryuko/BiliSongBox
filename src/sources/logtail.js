import { createHash, randomUUID } from 'node:crypto';
import { constants, watch } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseCommand } from '../core/commands.js';
import { danmuLogFile, logLine, positiveInt64 } from './messages.js';

const CHUNK = 64 * 1024;
const MAX_LINE = 64 * 1024;
const WINDOW = 96;
const empty = Buffer.alloc(0);
const utf8 = new TextDecoder('utf-8', { fatal: true });
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

class LogIssue extends Error {}
function fileId(info) {
  return [info.dev, info.ino, info.birthtimeNs].join(':');
}
function fileSize(info) {
  const size = Number(info.size);
  if (!info.isFile() || !Number.isSafeInteger(size)) throw new LogIssue('请选择可按字节读取的普通日志文件');
  return size;
}
function appendWindow(previous, next) {
  if (next.length >= WINDOW) return Buffer.from(next.subarray(next.length - WINDOW));
  return Buffer.concat([previous.subarray(Math.max(0, previous.length + next.length - WINDOW)), next]);
}
async function readWindow(file, start, size) {
  const bytes = Buffer.alloc(size);
  if (size) {
    const result = await file.read(bytes, 0, size, start);
    if (result.bytesRead !== size) throw new LogIssue('文件字节边界发生变化，正在重新核对');
  }
  return bytes;
}
async function edges(file, offset) {
  const size = Math.min(offset, WINDOW);
  const tail = await readWindow(file, offset - size, size);
  const head = offset <= WINDOW ? tail : await readWindow(file, 0, size);
  return { head, tail };
}
function writeResult(callback, ...args) {
  try { return callback(...args); }
  catch { throw new LogIssue('处理结果或断点未能提交，保留原位置并等待重试'); }
}
function diagnostic(error) {
  if (error instanceof LogIssue) return error.message;
  if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return '等待所选路径出现日志文件';
  if (['EACCES', 'EPERM', 'EBUSY'].includes(error?.code)) return '暂时无法只读打开日志，请核对权限或文件占用';
  return '暂时无法读取日志，正在重试';
}

export class LogTailSource {
  #path;
  #roomId;
  #pluginFile;
  #key;
  #reset;
  #pollMs;
  #onStatus;
  #onEvent;
  #getCheckpoint;
  #saveCheckpoint;
  #run;

  constructor(options) {
    if (typeof options.path !== 'string' || !path.isAbsolute(options.path)) throw new Error('请选择日志文件的绝对路径');
    if (!['jsonl', 'auto'].includes(options.parserProfile ?? 'auto')) throw new Error('日志格式无法识别');
    if (!['utf8', 'utf-8'].includes(String(options.encoding ?? 'utf8').toLowerCase())) throw new Error('当前支持 UTF-8 日志');
    this.#path = path.normalize(options.path);
    this.#pluginFile = danmuLogFile(path.basename(this.#path));
    this.#roomId = positiveInt64(options.roomId, '房间号');
    this.#key = 'log:' + hash(JSON.stringify([options.showId ?? 'default', this.#roomId, this.#path, 'jsonl']));
    this.#reset = options.resetCheckpoint === true;
    this.#pollMs = options.pollMs ?? 1000;
    if (!Number.isSafeInteger(this.#pollMs) || this.#pollMs < 10 || this.#pollMs > 60_000) throw new Error('日志检查间隔须在 10 到 60000 毫秒之间');
    this.#onEvent = options.onEvent;
    this.#onStatus = options.onStatus ?? (() => {});
    this.#getCheckpoint = options.getCheckpoint;
    this.#saveCheckpoint = options.saveCheckpoint;
    if (![this.#onEvent, this.#getCheckpoint, this.#saveCheckpoint].every(fn => typeof fn === 'function')) {
      throw new Error('日志接入需要同步的接收与断点存取函数');
    }
  }

  async start() {
    if (this.#run?.stopped) await this.#run.job;
    if (this.#run) return this.#run.ready.promise;
    const run = { stopped: false, ready: Promise.withResolvers(), cursor: null, wake: null, activation: null,
      state: { mode: 'logtail', roomId: this.#roomId, status: 'connecting', detail: '正在只读打开日志',
        filePresent: false, detectedFormat: null, lastBytesAt: null, lastRecordAt: null, lastEventAt: null, lastLiveAt: null,
        lastGapAt: null, lastGapReason: null, lastIssue: null, committedOffset: null,
        parseErrors: 0, skippedBacklog: 0, rotations: 0 } };
    this.#run = run;
    run.job = Promise.resolve().then(() => this.#follow(run)).finally(() => {
      run.ready.resolve();
      this.#run = null;
    });
    return run.ready.promise;
  }

  async stop() {
    const run = this.#run;
    if (!run) return;
    run.stopped = true;
    run.wake?.();
    await run.job;
  }

  async activateAtEnd(commit) {
    const run = this.#run;
    if (!run || run.stopped || !run.cursor) throw new LogIssue('日志来源已停止或尚未就绪');
    if (run.activation) throw new LogIssue('该日志来源正在启用');
    if (typeof commit !== 'function') throw new LogIssue('需要同步的来源切换函数');
    const request = { ...Promise.withResolvers(), commit };
    run.activation = request;
    run.wake?.();
    return request.promise;
  }

  async #activate(run) {
    const request = run.activation;
    const previous = run.cursor;
    try {
      await this.#open(run, 'activate', request.commit);
      await previous.file.close().catch(() => { run.state.lastIssue = '切换完成，旧日志句柄未能正常关闭'; });
      request.resolve();
    } catch (error) {
      request.reject(error instanceof LogIssue || error?.status ? error : new LogIssue(diagnostic(error)));
    } finally {
      run.activation = null;
    }
  }

  #publish(run, status, detail) {
    Object.assign(run.state, { status, detail });
    const serial = JSON.stringify(run.state);
    if (serial === run.sent) return;
    run.sent = serial;
    this.#onStatus({ ...run.state });
  }

  async #follow(run) {
    this.#publish(run, 'connecting', '正在只读打开日志');
    let watcher;
    try {
      // fs.watch only wakes the reader. Periodic identity, size and boundary checks also run on Windows.
      watcher = watch(path.dirname(this.#path), { persistent: false }, (_type, name) => {
        if (!name || name === path.basename(this.#path)) run.wake?.();
      });
      watcher.on('error', () => watcher.close());
    } catch { /* Polling also covers unavailable directories and unsupported directory watchers. */ }

    let failures = 0;
    try {
      while (!run.stopped) {
        if (run.activation) await this.#activate(run);
        if (run.stopped) break;
        let more = false;
        try {
          more = await this.#poll(run);
          failures = 0;
        } catch (error) {
          failures++;
          if (error.code === 'ENOENT' || error.code === 'ENOTDIR') run.state.filePresent = false;
          this.#publish(run, 'degraded', diagnostic(error));
        } finally {
          run.ready.resolve();
        }
        if (run.stopped) break;
        if (run.activation) continue;
        if (more) { await delay(0); continue; }
        const wait = Math.min(30_000, this.#pollMs * (2 ** Math.min(failures, 5)));
        await new Promise(resolve => {
          const timer = setTimeout(() => run.wake(), wait);
          run.wake = () => { clearTimeout(timer); run.wake = null; resolve(); };
        });
      }
    } finally {
      run.activation?.reject(new LogIssue('日志来源已停止，未切换接收来源'));
      watcher?.close();
      await run.cursor?.file.close();
      this.#publish(run, 'stopped', '日志跟读已停止');
    }
  }

  async #open(run, mode, commit) {
    const file = await open(this.#path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    try {
      const info = await file.stat({ bigint: true });
      await this.#position(run, file, info, mode, commit);
    } catch (error) {
      await file.close();
      throw error;
    }
  }

  async #position(run, file, info, mode, commit) {
    const size = fileSize(info), identity = fileId(info);
    let saved = null;
    if (mode === 'attach' && !this.#reset) {
      try { saved = this.#getCheckpoint(this.#key); }
      catch { throw new LogIssue('读取断点失败，等待本地存储恢复'); }
    }
    let offset = mode === 'attach' || mode === 'activate' ? size : 0;
    let bytes, generation = randomUUID(), recoveryEnd = 0, dropping;
    const compatible = saved && saved.key === this.#key && saved.fileId === identity
      && typeof saved.generation === 'string' && saved.generation && Number.isSafeInteger(saved.offset)
      && saved.offset >= 0 && saved.offset <= size;
    if (compatible) {
      const atSaved = await edges(file, saved.offset);
      if (hash(atSaved.tail) === saved.boundary && (!saved.prefix || hash(atSaved.head) === saved.prefix)) {
        offset = saved.offset;
        bytes = atSaved;
        generation = saved.generation;
        dropping = saved.discardUntilNewline === true ? 'initial' : null;
        recoveryEnd = size;
      }
    }
    const resumed = Boolean(bytes);
    const { head, tail } = bytes ?? await edges(file, offset);
    if (!resumed) dropping = offset && tail.at(-1) !== 10 ? 'initial' : null;
    const checkpoint = { key: this.#key, fileId: identity, generation, offset,
      boundary: hash(tail), prefix: hash(head), discardUntilNewline: Boolean(dropping) };
    const detectedFormat = await this.#sampleFormat(file, size);
    if (mode === 'attach' || mode === 'activate') {
      const named = await stat(this.#path, { bigint: true });
      if (fileId(named) !== identity || named.size < info.size) {
        throw new LogIssue('打开时日志轮转或截断，正在重新核对起点');
      }
      if (named.mtimeNs !== info.mtimeNs) {
        const check = await edges(file, offset);
        if (!check.head.equals(head) || !check.tail.equals(tail)) throw new LogIssue('打开时日志边界被改写，正在重新核对');
      }
      if (run.stopped) throw new LogIssue('日志来源已停止，未切换接收来源');
    }
    if (!resumed) writeResult(this.#saveCheckpoint, checkpoint);
    if (mode === 'activate') {
      // The candidate checkpoint is staged before the owner's synchronous SQLite commit.
      // No reader turn or later record can intervene between that commit and installing this cursor.
      if (run.stopped) throw new LogIssue('日志来源已停止，未切换接收来源');
      try { commit(); } catch (error) {
        if (error?.status) throw error;
        throw new LogIssue('来源切换未能提交，仍由原来源接单');
      }
    }

    const old = run.cursor;
    if (mode === 'rotate' || mode === 'rewrite') run.state.rotations++;
    let gap = null;
    if (saved && !resumed) gap = '上次断点与文件不符，本次从末尾继续，请核对停机期间的记录';
    if (mode === 'rewrite') gap = '日志发生截断或覆盖，已从新内容开头读取，请核对被覆盖的区间';
    if (mode === 'rotate' && old.position !== old.checkpoint.offset) gap = '旧文件末尾有未完成的记录，已切换到新文件';
    if (gap) Object.assign(run.state, { lastGapAt: Date.now(), lastGapReason: gap });
    run.cursor = { file, fileId: identity, position: offset, head, tail, pending: empty,
      dropping, recoveryEnd, checkpoint };
    Object.assign(run.state, { committedOffset: offset, filePresent: true, detectedFormat,
      lastRecordAt: null, lastEventAt: null, lastLiveAt: null });
    if (gap) this.#publish(run, run.state.status, gap);
  }

  // A bounded read can identify existing records without replaying them or claiming live activity.
  async #sampleFormat(file, size) {
    if (!size) return null;
    const length = Math.min(size, MAX_LINE + 1);
    const sample = await readWindow(file, size - length, length);
    let end = sample.lastIndexOf(10);
    for (let count = 0; end > 0 && count < 32; count++) {
      const start = sample.lastIndexOf(10, end - 1) + 1;
      if (!start && length < size) break; // The first line may begin outside the sampled bytes.
      try {
        const row = logLine(utf8.decode(sample.subarray(start, end)).trim(), this.#roomId, 'preview', this.#pluginFile);
        if (row) return row.logFormat;
      } catch { /* Other lines in the same sample can still be recognizable. */ }
      end = start - 1;
    }
    return null;
  }

  async #poll(run) {
    if (!run.cursor) await this.#open(run, 'attach');
    let cursor = run.cursor;
    const opened = await cursor.file.stat({ bigint: true });
    const size = fileSize(opened);
    const bytesAtCursor = size < cursor.position ? null : await edges(cursor.file, cursor.position);
    if (!bytesAtCursor || !cursor.tail.equals(bytesAtCursor.tail) || !cursor.head.equals(bytesAtCursor.head)) {
      await this.#position(run, cursor.file, opened, 'rewrite');
      cursor = run.cursor;
    }
    let chunks = 0;
    while (!run.stopped && cursor.position < size && chunks++ < 4) {
      const bytes = Buffer.allocUnsafe(Math.min(CHUNK, size - cursor.position));
      const { bytesRead } = await cursor.file.read(bytes, 0, bytes.length, cursor.position);
      if (!bytesRead) break;
      run.state.lastBytesAt = Date.now();
      this.#consume(run, cursor, bytes.subarray(0, bytesRead));
    }
    if (run.stopped) return false;
    const named = await stat(this.#path, { bigint: true });
    if (fileId(named) !== cursor.fileId) {
      // The old handle survives a rename. Drain its last writes before opening the new path.
      if (cursor.position < fileSize(await cursor.file.stat({ bigint: true }))) return true;
      await this.#open(run, 'rotate');
      await cursor.file.close();
      return true;
    }
    run.state.filePresent = true;
    const detail = run.state.detectedFormat
      ? (run.state.lastLiveAt ? '已收到本房间普通弹幕，正在继续跟读' : '已识别本房间弹幕格式，等待新增弹幕')
      : (run.state.lastIssue ?? '已打开日志，等待可识别的本房间普通弹幕');
    this.#publish(run, 'connected', detail);
    return cursor.position < size;
  }

  #consume(run, cursor, bytes) {
    for (let at = 0; at < bytes.length && !run.stopped;) {
      const lf = bytes.indexOf(10, at);
      const end = lf < 0 ? bytes.length : lf + 1;
      const piece = bytes.subarray(at, lf < 0 ? end : lf);
      const nextOffset = cursor.position + end - at;
      const chunk = bytes.subarray(at, end);
      const nextTail = appendWindow(cursor.tail, chunk);
      const nextHead = cursor.head.length === WINDOW ? cursor.head
        : Buffer.concat([cursor.head, chunk.subarray(0, WINDOW - cursor.head.length)]);
      const dropping = cursor.dropping || (cursor.pending.length + piece.length > MAX_LINE ? 'long' : null);
      const content = dropping ? empty : (cursor.pending.length ? Buffer.concat([cursor.pending, piece]) : piece);
      if (lf < 0) {
        cursor.pending = content;
        cursor.dropping = dropping;
      } else {
        const cp = { ...cursor.checkpoint, offset: nextOffset, boundary: hash(nextTail),
          prefix: hash(nextHead), discardUntilNewline: false };
        this.#commitLine(run, cursor, content, dropping, cp);
        // Move both in-memory boundaries only after the synchronous transaction returns successfully.
        cursor.checkpoint = cp;
        cursor.pending = empty;
        cursor.dropping = null;
        run.state.committedOffset = cp.offset;
      }
      cursor.position = nextOffset;
      cursor.head = nextHead;
      cursor.tail = nextTail;
      at = end;
    }
  }

  #commitLine(run, cursor, bytes, dropping, checkpoint) {
    let event, issue;
    if (dropping === 'long') issue = '有记录超过 64 KiB，已跳过至换行';
    else if (!dropping) {
      try {
        const text = utf8.decode(bytes).trim();
        if (text) {
          const localId = 'log:' + checkpoint.generation + ':' + cursor.checkpoint.offset + '-' + checkpoint.offset;
          event = logLine(text, this.#roomId, localId, this.#pluginFile);
        }
      } catch { issue = '有记录未识别为支持的 UTF-8 弹幕格式，已跳过该行'; }
    }

    const now = Date.now();
    const backlog = event && checkpoint.offset <= cursor.recoveryEnd;
    const expired = backlog && (!event.timestamp || event.timestamp < now - 120_000 || event.timestamp > now + 5000);
    const skip = backlog && (expired || !parseCommand(event.text));
    if (event && !skip) {
      event.timestamp ??= now;
      writeResult(this.#onEvent, event, checkpoint);
      run.state.lastEventAt = now;
      if (!backlog) run.state.lastLiveAt = now;
    } else {
      writeResult(this.#saveCheckpoint, checkpoint);
    }
    if (event) { run.state.lastRecordAt = now; run.state.detectedFormat = event.logFormat; }
    if (issue) {
      run.state.lastIssue = issue;
      run.state.parseErrors++;
    }
    if (skip) {
      run.state.skippedBacklog++;
      run.state.lastIssue = '停机积压仅自动补收最近 120 秒带可信时间的点歌';
    }
  }
}
