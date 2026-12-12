import { createApi } from './api.js';
import { element, byline, reactToRequests, statusLabel, waitingRows } from './view.js';

const api = createApi();
const id = (name) => document.getElementById(name);
let lastView = '';

function render(state) {
  const now = state.playing;
  reactToRequests(state);
  document.body.classList.remove('offline');
  document.body.classList.toggle('is-playing', now?.status === 'playing');
  const next = waitingRows(state).slice(0, 3);
  const signature = JSON.stringify([now, next]);
  if (signature === lastView) return;
  lastView = signature;
  id('overlay-label').textContent = now ? (statusLabel[now.status] || '当前曲目') : '直播点歌';
  id('overlay-title').textContent = now?.title || '等待点歌';
  const info = byline(now?.artist, now?.requestedBy && now.requestedBy + ' 点歌');
  id('overlay-byline').textContent = info;
  id('overlay-byline').hidden = !info;
  id('upcoming').hidden = next.length === 0;
  id('upcoming-tracks').replaceChildren(...next.map((row) => {
    const li = element('li');
    li.append(element('small', '', '#' + row.seq), element('span', '', byline(row.title || row.query, row.artist, row.requestedBy && row.requestedBy + ' 点歌')));
    return li;
  }));
}

async function refresh() {
  try {
    render(await api('/display'));
  } catch {
    lastView = '';
    document.body.classList.add('offline');
    document.body.classList.remove('is-playing');
    id('overlay-label').textContent = '直播点歌';
    id('overlay-title').textContent = '正在重连';
    id('overlay-byline').hidden = true;
    id('upcoming').hidden = true;
  } finally {
    setTimeout(refresh, 1400);
  }
}
refresh();
