import { createApi } from './api.js';
import { element, byline, reactToRequests, statusLabel, waitingRows } from './view.js';

const api = createApi();
const id = (name) => document.getElementById(name);
const params = new URLSearchParams(location.search);
function option(key, min, max, fallback) {
  const n = Number(params.get(key));
  return Number.isInteger(n) && n>=min && n<=max ? n : fallback;
}
const width = option('width',280,800,420);
const rows = option('rows',1,10,4);
const step = option('speed',2,6,4)*1000;
const card = document.querySelector('.overlay-card');
card.style.width = 'min(100%, '+(width-18)+'px)';
let lastView = '', motion;
function updateList(next) {
  const signature = JSON.stringify(next.map(r=>[r.seq,r.title,r.artist,r.requestedBy]));
  if (signature===lastView) return;
  lastView=signature;
  const list=id('upcoming-tracks');
  const previous = (motion?.currentTime || 0)/step;
  const anchor = list.children[Math.floor(previous)%list.children.length]?.dataset.seq;
  motion?.cancel();
  motion=null;
  id('upcoming').hidden = !next.length;
  id('song-count').textContent = next.length+' 首';
  const items = next.map((row,index)=>{
    const li=element('li');
    li.dataset.seq=row.seq;
    const info=element('div','info');
    info.append(element('strong','',row.title || row.query),element('span','',row.artist || statusLabel[row.status] || '待播'));
    li.append(element('small','',String(index+1).padStart(2,'0')),info,element('span','requester',row.requestedBy+' 点歌'));
    return li;
  });
  list.replaceChildren(...items);
  const seam=id('seam');
  seam.replaceChildren();
  card.style.setProperty('--rows',Math.min(rows,next.length));
  if (next.length<=rows) return;
  seam.append(...items.slice(0,rows).map(li=>li.cloneNode(true)));
  // Translate by exactly one list. Preserve the visible entry on live edits.
  const end = -100*next.length/(next.length+rows);
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const frames = [];
  for (let i=0;i<next.length;i++) {
    const transform = 'translateY('+(end*i/next.length)+'%)';
    frames.push({offset:i/next.length,transform},
      {offset:(i+.82)/next.length,transform,easing:reduced?'steps(1)':'ease-in-out'});
  }
  frames.push({offset:1,transform:'translateY('+end+'%)'});
  motion=id('reel').animate(frames,{duration:step*next.length,iterations:Infinity});
  const index = items.findIndex(li=>li.dataset.seq===anchor);
  if (index>=0) motion.currentTime=(index+previous%1)*step;
}

function render(state) {
  const now = state.playing;
  reactToRequests(state);
  document.body.classList.remove('offline');
  document.body.classList.toggle('is-playing', now?.status === 'playing');
  updateList(waitingRows(state));
  id('overlay-label').textContent = now ? (statusLabel[now.status] || '当前曲目') : '直播点歌';
  id('overlay-title').textContent = now?.title || '等待点歌';
  const info = byline(now?.artist, now?.requestedBy && now.requestedBy + ' 点歌');
  id('overlay-byline').textContent = info;
  id('overlay-byline').hidden = !info;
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
