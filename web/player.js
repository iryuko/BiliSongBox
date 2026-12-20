const milliseconds = (seconds) => Number.isFinite(seconds) ? Math.max(0, Math.round(seconds * 1000)) : 0;

export class LocalOutput {
  constructor(audio, api, { now = Date.now, onChange = () => {} } = {}) {
    this.audio = audio;
    this.api = api;
    this.now = now;
    this.onChange = onChange;
    this.clientId = crypto.randomUUID();
    this.lease = null;
    this.activating = false;
    this.generation = 0;
    this.active = null;
    this.finished = new Set();
    this.reports = [];
    this.status = '';
    audio.loop = false;
    audio.addEventListener('playing', () => {
      if (this.active && !this.active.done && !audio.paused) {
        this.active.started = true;
        this.active.progressAt = this.now();
        this.onChange();
      }
    });
    audio.addEventListener('ended', () => {
      if (audio.ended) this.finish('ended');
    });
    audio.addEventListener('pause', () => {
      if (audio.paused && !audio.ended && this.active?.started && !this.active.done) {
        this.queueReport(this.active,'paused');
        this.onChange();
      }
    });
    audio.addEventListener('loadedmetadata', () => {
      const job=this.active;
      if (!job || job.done || !job.durationMs || !Number.isFinite(audio.duration)) return;
      if (audio.duration*1000 < job.durationMs-4500) {
        this.finish('error','音频比目录时长短，可能为试听片段，已跳过');
        audio.pause();
      }
    });
    audio.addEventListener('error', () => {
      if (audio.error) this.finish('error', '音频加载失败，已跳过该曲');
    });
  }

  get enabled() { return Boolean(this.lease); }

  async enable() {
    if (this.enabled || this.activating) return;
    this.activating = true;
    const generation = this.generation;
    this.status = '正在连接本机音频输出…';
    this.onChange();
    try {
      // Start on the click call stack, before any network wait. Reuse this exact element for songs.
      this.audio.src = '/assets/unlock.wav';
      await this.audio.play();
      this.audio.pause();
      if (this.generation !== generation) return;
      const { lease } = await this.api('/local/claim', { clientId: this.clientId });
      if (this.generation !== generation) return;
      if (!lease) throw new Error('服务未返回播放授权');
      this.lease = lease;
      this.lastPollAt = this.now();
      this.status = globalThis.document?.documentElement?.dataset.songboxDesktop === '1'
        ? '点歌台已启用播放。收起窗口后音乐会继续播放。' : '声音从此标签页输出，请保持页面打开。';
    } catch (error) {
      if (this.generation !== generation) return;
      this.status = error.name === 'NotAllowedError' ? '浏览器未放行音频。请允许声音，再点启用。' : error.message;
      throw error;
    } finally {
      if (this.generation === generation) this.activating = false;
      this.onChange();
    }
  }

  disconnect(detail = '') {
    this.generation++;
    this.lease = null;
    this.activating = false;
    this.active = null;
    this.reports = [];
    this.audio.pause();
    this.status = detail;
    this.onChange();
  }

  checkConnection() {
    if (this.enabled && this.now() - this.lastPollAt >= 4000) {
      this.disconnect('播放连接中断，声音已停止。请重新启用本机播放。');
    }
  }

  async poll() {
    this.checkConnection();
    if (!this.enabled || this.polling) return;
    const lease = this.lease;
    const sentAt = this.now();
    this.polling = true;
    try {
      const { job } = await this.api('/local/poll', { lease }, 2400);
      if (this.lease !== lease) return;
      this.lastPollAt = sentAt;
      if (job) this.applyJob(job);
      const track=this.active;
      if (track && !track.done && (!track.started || !this.audio.paused)) {
        if (this.audio.currentTime>0 && this.audio.currentTime!==track.position) {
          track.position=this.audio.currentTime;
          track.progressAt=this.now();
        } else if (this.now()-track.progressAt > (track.started?18000:8000)) {
          this.finish('error','音频长时间没有进度，已跳过');
          this.audio.pause();
        }
      }
      if (this.active?.started && !this.active.done && !this.audio.paused && this.audio.currentTime > 0) {
        this.queueReport(this.active, 'playing');
      }
      // Serialize progress and terminal reports. Keep the last report for retry if its reply is lost.
      while (this.lease === lease && this.reports.length) {
        const event = this.reports[0];
        await this.api('/local/report', { lease, ...event }, 2200);
        if (this.reports[0] === event) this.reports.shift();
      }
    } catch (error) {
      if (this.lease !== lease) return;
      if ([401, 403, 409].includes(error.status)) {
        this.disconnect('本机播放授权已失效，声音已停止。' + error.message);
      } else {
        this.checkConnection();
      }
    } finally {
      this.polling = false;
    }
  }

  applyJob(job) {
    if (!job.attemptId || !job.trackId) return;
    if (job.action === 'stop') {
      if (this.lastStop === job.attemptId) return;
      this.lastStop = job.attemptId;
      if (this.active?.attemptId === job.attemptId && !this.active.done) {
        this.finish('paused');
        this.audio.pause();
      } else {
        this.remember(job.attemptId);
        this.queueReport(job, 'paused', '', false);
      }
      return;
    }
    if (job.action !== 'play' || this.finished.has(job.attemptId) || this.active?.attemptId === job.attemptId) return;
    if (this.active) this.remember(this.active.attemptId);
    this.active = null;
    this.audio.pause();
    // A newer server assignment fences any late event from the old attempt.
    this.reports = this.reports.filter((event) => event.attemptId === job.attemptId);
    const active = this.active = { ...job, started: false, done: false, progressAt:this.now() };
    try {
      const origin = globalThis.location?.origin ?? 'http://localhost';
      if (new URL(job.url, origin).origin !== origin) throw new Error('本地曲目地址必须来自本机服务');
      this.audio.src = job.url;
      this.audio.play().catch((error) => {
        if (this.active === active) this.finish('error', error.message || '浏览器未能播放此曲');
      });
    } catch (error) {
      this.finish('error', error.message);
    }
  }

  remember(attemptId) {
    this.finished.add(attemptId);
    if (this.finished.size > 128) this.finished.delete(this.finished.values().next().value);
  }

  finish(state, detail = '') {
    const job = this.active;
    if (!this.lease || !job || job.done) return;
    if (state === 'ended' && job.started && this.audio.currentTime > 0) this.queueReport(job, 'playing');
    job.done = true;
    this.remember(job.attemptId);
    this.queueReport(job, state, detail);
    this.onChange();
  }

  queueReport(job, state, detail = '', readTime = true) {
    const event = {
      attemptId: job.attemptId, trackId: job.trackId, state,
      positionMs: readTime ? milliseconds(this.audio.currentTime) : 0,
      durationMs: readTime ? milliseconds(this.audio.duration) : 0,
    };
    if (detail) event.detail = detail;
    const last = this.reports.at(-1);
    if (last?.attemptId === job.attemptId && last.state === state) this.reports.pop();
    this.reports.push(event);
  }
}
