import { createHash, randomUUID } from 'node:crypto';
import { readdirSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { matchTracks, normalize } from '../core/commands.js';
import { problem } from '../core/queue.js';

const bundled = fileURLToPath(new URL('../../media/', import.meta.url));
const extensions = new Set(['.wav', '.mp3', '.m4a', '.ogg', '.flac', '.aac', '.webm']);
const idle = () => ({ state: 'idle', trackId: null, positionMs: 0 });
export class LocalPlayer {
  constructor({ musicDir, now = Date.now, builtin = false } = {}) {
    this.builtin = builtin;
    this.id = 'local';
    this.label = '本地曲库';
    this.searchInBackground = true;
    this.autoSelect = true;
    this.now = now;
    this.library = new Map();
    this.snapshotValue = idle();
    this.dirs = new Set([bundled, ...(musicDir ? [path.resolve(musicDir)] : [])]);
    this.rescan();
  }
  rescan() {
    const tracks = new Map();
    for (const directory of this.dirs) {
      const base = realpathSync(directory);
      for (const entry of readdirSync(base, { withFileTypes: true })) {
        const ext = path.extname(entry.name);
        if (!entry.isFile() || !extensions.has(ext.toLowerCase())) continue;
        const stem = entry.name.slice(0, -ext.length);
        const split = stem.lastIndexOf(' - ');
        const id = createHash('sha256')
          .update(base + '\\0' + entry.name)
          .digest('hex')
          .slice(0, 24);
        tracks.set(id, {
          track: {
            id,
            title: split < 0 ? stem : stem.slice(0, split),
            artist: split < 0 ? '' : stem.slice(split + 3),
          },
          file: path.join(base, entry.name),
          base,
        });
      }
    }
    this.library = tracks;
  }
  listTracks() {
    return [...this.library.values()].map((x) => x.track);
  }
  async search(query) {
    const parts = normalize(query).split(/\s+/).filter(Boolean);
    const library = this.listTracks();
    const hits = library.filter((t) =>
      parts.every((word) => normalize(t.title + ' ' + t.artist).includes(word)),
    );
    return hits.length ? hits : matchTracks(query,library);
  }
  mediaPath(id) {
    const item = this.library.get(id);
    if (!item) return null;
    try {
      return realpathSync(item.file) === item.file ? item.file : null;
    } catch {
      return null;
    }
  }
  live() {
    return !!this.owner && this.now() - this.owner.at < 8000;
  }
  async probe() {
    return {
      available: this.live(),
      searchInBackground: true,
      detail: this.live() ? '本机播放器已连接' : '请在控制台启用本机播放',
    };
  }
  claim(clientId) {
    if (typeof clientId !== 'string' || !clientId || clientId.length > 128)
      throw problem('缺少播放页标识', 400);
    if (this.live()) throw problem('另一个播放页正持有本机声音');
    if (this.job) {
      this.clearJob();
      this.snapshotValue = {
        ...this.snapshotValue,
        state: this.builtin ? 'error' : 'unknown',
        detail: this.builtin ? '原播放页已断开，已跳过中断的歌曲' : '原播放页失联，请核对后跳过',
      };
    }
    this.owner = { clientId, lease: randomUUID(), at: this.now() };
    return { lease: this.owner.lease };
  }
  owns(lease) {
    return this.live() && this.owner.lease === lease;
  }
  touch(lease) {
    if (!this.owns(lease)) throw problem('播放页租约已失效，请重新启用本机播放');
    this.owner.at = this.now();
  }
  poll(lease) {
    this.touch(lease);
    return { job: this.job && { ...this.job } };
  }
  report({ lease, attemptId, trackId, state, positionMs, durationMs, detail }) {
    this.touch(lease);
    if (attemptId !== this.snapshotValue.attemptId || trackId !== this.snapshotValue.trackId || !attemptId)
      throw problem('播放回报已过期');
    if (!['playing', 'paused', 'ended', 'error'].includes(state)) throw problem('未知播放回报', 400);
    if (['ended', 'error'].includes(this.snapshotValue.state)) return;
    this.snapshotValue = {
      attemptId,
      trackId,
      state,
      positionMs: Number.isFinite(positionMs) ? Math.max(0, positionMs) : 0,
      durationMs: Number.isFinite(durationMs) ? Math.max(0, durationMs) : 0,
      detail: String(detail || '').slice(0, 160),
    };
    if (state === 'ended' || state === 'error') this.clearJob();
  }
  async play(track, { attemptId }) {
    if (!this.live()) throw Object.assign(new Error('请启用本机播放'), { code: 'PROVIDER_UNAVAILABLE' });
    if (!this.mediaPath(track.id)) throw Object.assign(new Error('本地音频已移除'), { code: 'UNPLAYABLE' });
    this.assign(track.id,attemptId,{fileId:track.id,source:'本地音乐'});
  }
  clearJob() {
    this.stream?.controller.abort();
    this.artwork = null;
    this.stream = null;
    this.job = null;
  }
  assign(trackId,attemptId,{stream,fileId,durationMs,source,artwork,audioProvider}) {
    if (!this.live()) throw Object.assign(new Error('播放页已断开，请重新启用播放'),{code:'UNPLAYABLE'});
    this.clearJob();
    this.artwork = artwork || (fileId ? {fileId} : null);
    if (stream) {
      const controller=new AbortController();
      this.stream={url:stream,audioProvider,attemptId,controller,signal:controller.signal};
    }
    const url = stream ? '/media/stream/'+attemptId : '/media/'+fileId;
    this.job = {attemptId,trackId,action:'play',url,source,durationMs};
    this.snapshotValue = {attemptId,trackId,state:'starting',positionMs:0};
  }
  async snapshot() {
    if (this.job && !this.live()) {
      if (!this.builtin) return { ...this.snapshotValue, state: 'unknown', detail: '播放页已失联' };
      this.clearJob();
      this.snapshotValue = { ...this.snapshotValue, state:'error', detail:'播放页已断开，请重新启用播放' };
    }
    return this.snapshotValue;
  }
  async stop({ attemptId, signal }) {
    if (this.job && this.job.attemptId !== attemptId) throw problem('播放尝试已改变');
    if (this.job && this.live()) {
      this.job = { ...this.job, action: 'stop' };
      const deadline = this.now() + 4500;
      while (!['ended', 'paused', 'error'].includes(this.snapshotValue.state) && this.live()) {
        if (this.now() >= deadline) throw problem('等待本机播放页停声超时');
        await delay(60, undefined, { signal });
      }
    }
    this.clearJob();
    this.snapshotValue = idle();
  }
}
