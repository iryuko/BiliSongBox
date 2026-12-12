export const statusLabel = {
  received: '已接单', resolving: '查歌中', choice: '待选曲', ready: '已就绪', starting: '等待开播确认',
  playing: '播放中', done: '已播完', skipped: '已跳过', cancelled: '已取消', failed: '失败',
};

export const sourceLabel = { manual: '手动点歌', logtail: '本地日志', openlive: 'B 站官方实时' };
export const providerLabel = { local: '本地曲库', netease: '网易云音乐', qqmusic: 'QQ 音乐' };

export function waitingRows(state) {
  return (state.queue || []).filter((row) => !state.playing || row.seq !== state.playing.seq);
}

let lastSequence = null;
let reactionTimer;
export function reactToRequests({ queue, playing, recent = [] }) {
  // A move, reload or removal should never trigger the new-song expression.
  let latest = playing?.seq || 0;
  for (const row of queue) latest = Math.max(latest, row.seq);
  for (const row of recent) latest = Math.max(latest, row.seq);
  const received = lastSequence !== null && latest > lastSequence;
  if (received) {
    clearTimeout(reactionTimer);
    document.body.classList.add('has-request');
    reactionTimer = setTimeout(() => document.body.classList.remove('has-request'), 2000);
  }
  lastSequence = Math.max(lastSequence ?? 0, latest);
  return received ? latest : null;
}

export function playbackLabel(row, target) {
  if (!row) return '当前播放';
  if (target && target.attemptId === row.attemptId) {
    if (target.state === 'paused') return target.manual ? '客户端已暂停 · 主播已确认' : '客户端已暂停';
    if (target.manual && ['awaiting_operator','unknown'].includes(target.state)) return '等待主播核对';
    if (target.manual && target.state === 'playing' && row.status === 'playing') return '播放中 · 主播已确认';
  }
  return row.status === 'playing' ? '正在播放' : '等待开播确认';
}

export function allowedDesktopReports(target) {
  if (target?.orphan) return ['paused','ended'];
  if (!target?.manual) return [];
  return ['playing','paused','ended','unplayable'].filter((state) => state !== target.state);
}

export function officialHref(provider, raw) {
  try {
    const url = new URL(raw);
    const hosts = provider === 'netease' ? ['music.163.com', 'm.music.163.com', 'y.music.163.com']
      : provider === 'qqmusic' ? ['y.qq.com', 'i.y.qq.com'] : [];
    if (url.protocol === 'https:' && !url.port && !url.username && !url.password && hosts.includes(url.hostname)) return url.href;
  } catch { /* Incomplete or absent links stay inactive. */ }
  return null;
}

export function element(tag, className, text) {
  const out = document.createElement(tag);
  if (className) out.className = className;
  if (text !== undefined && text !== null) out.textContent = text;
  return out;
}

export function byline(...parts) { return parts.filter(Boolean).join(' · '); }

// Decorative covers are stable when songs move between the library and the queue.
export function sleeve(title = '') {
  const index = title === '星轨' ? 0 : title === '雨后' ? 1
    : Array.from(title || '').reduce((sum, ch) => sum + ch.codePointAt(0), 0) % 4;
  const cover = element('span', 'sleeve sleeve-' + index);
  cover.setAttribute('aria-hidden', 'true');
  return cover;
}
