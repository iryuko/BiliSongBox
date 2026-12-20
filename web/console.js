import { createApi, idempotentPost } from './api.js';
import { createMixer } from './mixer.js';
import { LocalOutput } from './player.js';
import { createFox } from './fox.js';
import { createCover } from './artwork.js';
import { mountStudio } from './studio.js';
import { Catalog } from './catalog.js';
import { createGuide } from './guide.js';
import { ConnectionPanel } from './connections.js';
import {
  allowedDesktopReports, byline, element, officialHref, playbackLabel, providerLabel,
  reactToRequests, statusLabel, waitingRows,
} from './view.js';

const id = (name) => document.getElementById(name);
const all = (selector) => [...document.querySelectorAll(selector)];
const api = createApi();
const submit = idempotentPost(api);
const audio = id('local-audio');
const updateCover = createCover(id('playing-cover'));
const renderFox = createFox(document.querySelector('.radio-fox'));
const signatures = new Map();
let state = null;
let online = false;
let queueView = 'queue';
let feedbackTimer;
let refreshing;
let refreshAgain = false;
const output = new LocalOutput(audio, api, { onChange: renderAudio });
const mixer = createMixer(audio,output,api,notify);
const catalog = new Catalog(api, { fillQuery, run: action });
const connections = new ConnectionPanel(api, action, () => state);
const guide = createGuide({connections,output,action,stateOf:()=>state});
const renderStudio = mountStudio(api,action,refresh);
const desktopApp = document.documentElement.dataset.songboxDesktop === '1';

function changed(key, value) {
  const next = JSON.stringify(value);
  if (signatures.get(key) === next) return false;
  signatures.set(key, next);
  return true;
}

function notify(message, error = false) {
  if (!message) return;
  const box = id('feedback');
  clearTimeout(feedbackTimer);
  box.textContent = message;
  box.classList.toggle('error', error);
  document.body.classList.toggle('has-error', error);
  box.hidden = false;
  feedbackTimer = setTimeout(() => {
    box.hidden = true;
    document.body.classList.remove('has-error');
  }, error ? 7500 : 3600);
}

async function action(button, task, success) {
  if (button?.dataset.busy) return;
  if (!online) { notify('本机服务已断开，请等待重新连接。', true); return; }
  if (button) { button.dataset.busy = 'yes'; button.disabled = true; }
  try {
    const result = await task();
    notify(typeof success === 'function' ? success(result) : success);
  } catch (error) {
    notify(error.name === 'TimeoutError' ? '本机服务回执超时，请核对队列后重试。' : error.message || '本机服务不可达，请重试。', true);
  } finally {
    if (button) { delete button.dataset.busy; button.disabled = false; }
    await refresh();
  }
}

function disable(button, condition) { button.disabled = condition || Boolean(button.dataset.busy); }
function providers() { return state?.music?.providers || []; }
function platform(key) { return providers().find((item) => item.id === key)?.label || providerLabel[key] || key || ''; }

const menuToggle = id('menu-toggle');
function toggleMenu(open) {
  menuToggle.setAttribute('aria-expanded', String(open));
  menuToggle.setAttribute('aria-label', open ? '收起导航菜单' : '展开导航菜单');
}
menuToggle.addEventListener('click', () => toggleMenu(menuToggle.getAttribute('aria-expanded') !== 'true'));
function dismissMenu(restoreFocus = false) {
  if (menuToggle.getAttribute('aria-expanded') !== 'true') return;
  toggleMenu(false);
  if (restoreFocus) menuToggle.focus();
}
id('side-nav').addEventListener('click', event => {
  if (event.target.closest('a')) dismissMenu(true);
});
document.querySelector('.brand').addEventListener('click', () => dismissMenu());
document.addEventListener('click', event => {
  if (!event.target.closest('.sidebar')) dismissMenu();
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape') dismissMenu(true);
});
window.matchMedia('(max-width: 760px)').addEventListener('change', () => dismissMenu());

function renderRoute() {
  const setup = location.hash === '#connect';
  guide.route(setup);
  const gifts = location.hash === '#gifts';
  const settings = setup || gifts || ['#settings','#bilibili','#music'].includes(location.hash);
  id('gift-pane').hidden = !gifts;
  id('home-connect').hidden = settings;
  id('gift-shortcut').hidden = settings;
  // Use one room and credential form so edits survive navigation between the two pages.
  const target = id(gifts ? 'gift-connections' : 'room-connections');
  if (!target.contains(id('direct-controls'))) target.append(id('direct-controls'));
  id('room-title').textContent = gifts ? 'B 站礼物连接' : '我的直播间';
  if (gifts) id('official-details').open = true;
  const music = location.hash === '#music';
  id('bilibili-pane').hidden = setup || music || gifts;
  id('music-pane').hidden = !music;
  for (const [key,selected] of [['connect',setup],['bilibili',settings && !setup && !music && !gifts],['music',music],['gifts',gifts]]) {
    if(selected) id('tab-'+key).setAttribute('aria-current','page');
    else id('tab-'+key).removeAttribute('aria-current');
  }
  id('settings-page').hidden = !settings;
  id('console-page').hidden = settings;
  id('settings-heading').hidden = !settings;
  id('console-heading').hidden = settings;
  const title = setup ? '连接向导' : gifts ? '点歌权限' : music ? '音乐平台' : 'B 站直播间';
  id('settings-heading').textContent = title;
  if (settings) {
    id('nav-console').removeAttribute('aria-current');
    if (!gifts) id('connection-menu').open = true;
  } else id('nav-console').setAttribute('aria-current','page');
  dismissMenu();
  document.title = (settings ? title : '点歌台') + ' · BiliSongBox';
  if (state) renderState();
  window.scrollTo(0,0);
}
window.addEventListener('hashchange', renderRoute);
renderRoute();

function renderService(error) {
  online = !error;
  document.body.classList.toggle('offline', !online);
  const badge = id('service-status');
  badge.classList.toggle('online', online);
  badge.classList.toggle('offline', !online);
  badge.lastElementChild.textContent = online ? '本机在线' : '服务断开';
  badge.dataset.version = online && state?.version ? 'v'+state.version : '';
  const warning = id('network-warning');
  warning.hidden = online;
  if (!online) {
    id('connect-all').disabled=true;
    id('home-connect').disabled=true;
    id('desktop-netease').hidden = true;
    id('desktop-netease').removeAttribute('href');
    const reason = error.status === 403 ? '本机会话已更新。' : '暂时无法连接本机点歌服务。';
    warning.replaceChildren(reason + (state ? '当前显示上次读到的状态。' : '正在重试。') + ' ');
    const link = element('a', 'text-link', '重新打开控制台');
    link.href = '/console';
    warning.append(link);
  }
}

async function refresh() {
  if (refreshing) { refreshAgain = true; return refreshing; }
  refreshing = (async () => {
    do {
      refreshAgain = false;
      try {
        const data = await api('/state');
        if (!state && desktopApp && !location.hash && !data.settings.roomId && !data.queue.length && !data.recent.length) {
          history.replaceState(null,'','#connect');
          renderRoute();
        }
        state = data;
        renderService(null);
        renderState();
      } catch (error) {
        renderService(error);
        renderAudio();
        renderButtons();
      }
    } while (refreshAgain);
  })();
  try { await refreshing; } finally { refreshing = null; }
}

function appendSongLinks(node,row) {
  if (row.status!=='failed' || !row.track) return;
  for (const [key,raw] of [[row.provider,row.track.url],['qqmusic',row.track.qqUrl]]) {
    const url=officialHref(key,raw);
    if (!url) continue;
    const link=element('a','text-link',platform(key)+'详情 ↗');
    link.href=url;
    link.target='_blank';
    link.rel='noopener noreferrer';
    node.append('　',link);
  }
}

function renderState() {
  const now = state.playing;
  const next = waitingRows(state)[0];
  id('playing-label').textContent = playbackLabel(now, state.desktopTarget);
  id('playing-title').textContent = now?.title || now?.query || '等待播放';
  id('playing-artist').textContent = now ? byline(now.artist, platform(now.track?.audioProvider || now.provider), now.requestedBy && now.requestedBy + ' 点歌', '#' + now.seq)
    : next ? '下一首　' + byline(next.title || next.query, next.artist) : '点一首歌，或等待观众发来点歌弹幕';
  const received = reactToRequests(state);
  const last = state.recent?.[0];
  const notice = id('last-failure');
  notice.hidden = !state.music.builtin || last?.status !== 'failed';
  if (changed('last-failure',notice.hidden ? null : last)) {
    notice.replaceChildren();
    if (!notice.hidden) {
      const name=byline(last.title || last.query,last.artist);
      notice.textContent=(last.track?'已找到「'+name+'」，播放失败，已跳过。':'已跳过「'+name+'」。')+last.reason;
      appendSongLinks(notice,last);
    }
  }
  id('pause-reason').hidden = !state.paused;
  id('pause-reason').textContent = state.paused ? state.pauseReason || '派歌已暂停。' : '';
  id('dispatch-toggle').querySelector('use').setAttribute('href', state.paused ? '/assets/icons.svg#play' : '/assets/icons.svg#pause');
  id('dispatch-caption').textContent = state.paused ? '继续派歌' : '暂停派歌';
  id('dispatch-toggle').title = state.paused ? '允许服务继续派发队首歌曲' : '暂停派发后续歌曲，当前歌曲可继续播放';
  id('dispatch-status').textContent = state.paused ? '派歌已暂停' : '按序派歌';
  id('dispatch-status').className = 'tag dot ' + (state.paused ? 'caution' : 'good');
  renderProviders();
  connections.render(state);
  renderStudio(state);
  syncOpacity(state.overlayOpacity);
  guide.render(state,online);
  renderQueue();
  renderDesktop();
  renderAudio({ received });
  renderButtons();
  catalog.show(providers(), state.settings.defaultProvider, state.music.localTracks);
}

function renderButtons() {
  disable(id('dispatch-toggle'), !online || !state);
  const target = state?.desktopTarget;
  const waitForSilence = target?.orphan || (target?.manual && !['paused','idle','error','ended'].includes(target.state));
  disable(id('skip'), !online || !state?.playing?.attemptId || Boolean(waitForSilence));
  id('skip').title = waitForSilence ? '请先在原客户端暂停，并在下方确认停声' : '跳过当前曲目';
  disable(id('add-song'), !online || !providers().length);
}

function clockTime(seconds) {
  const n = Number.isFinite(seconds) && seconds >= 0 ? Math.floor(seconds) : 0;
  return Math.floor(n / 60) + ':' + String(n % 60).padStart(2, '0');
}

function renderAudio({ received } = {}) {
  updateCover(online ? state?.playing : null);
  const button = id('enable-audio');
  const builtin=!!state?.music.builtin;
  const other=builtin && !output.enabled && !output.activating && !!providers().find(p=>p.id==='local')?.available;
  mixer.update({builtin,online,other,busy:!!state?.queue.length || state?.paused || !!id('sound-check').dataset.busy});
  guide.renderAudio(other);
  const showLocal = builtin || !state || output.enabled || state.music.localTracks.length > 0 || state.queue.some(row=>row.provider==='local');
  button.hidden = !showLocal || (builtin && output.enabled);
  disable(button, !online || other || output.enabled || output.activating);
  id('audio-caption').textContent = output.enabled ? '本机播放已启用' : output.activating ? '正在启用…' : builtin ? '启用播放' : '启用本机播放';
  id('audio-note').textContent = output.status || (desktopApp ? '点击一次启用播放，收起窗口后可继续连播' :
    builtin ? '点击一次启用播放，保持此标签页打开即可自动连播' : '启用后，本地歌曲将在此标签页播放');
  const current = output.active;
  const now = state?.playing;
  const target = state?.desktopTarget;
  const playing = online && now?.status === 'playing'
    && (!target || target.attemptId !== now.attemptId || target.state === 'playing')
    && (!current || current.attemptId !== now.attemptId || (current.started && !current.done && !audio.paused));
  document.body.classList.toggle('is-playing', playing);
  const localTime = output.enabled && current && !current.done && state?.playing?.attemptId === current.attemptId && Number.isFinite(audio.duration) && audio.duration > 0;
  const desktopTime = target && target.attemptId === now?.attemptId && Number.isFinite(target.positionMs) && target.durationMs > 0;
  const showTime = localTime || desktopTime;
  const elapsed = localTime ? audio.currentTime : target?.positionMs / 1000;
  const duration = localTime ? audio.duration : target?.durationMs / 1000;
  const toggle=id('toggle-track');
  toggle.hidden=!(builtin && current?.started && !current.done && now?.attemptId===current.attemptId);
  toggle.textContent=audio.paused?'继续播放':'暂停播放';
  if (builtin && now && !target) {
    id('playing-label').textContent=toggle.hidden?'正在加载音频':audio.paused?'已暂停':'正在播放';
    if (!toggle.hidden) id('audio-note').textContent=(current.source || '内置播放器')+(desktopApp?' · 应用内输出':' · 本标签页输出');
  }
  if (mixer.active()) id('audio-note').textContent=desktopApp?'直播专用音频 · 可收起窗口':'直播专用音频 · 请保持点歌台标签页打开';
  if (other) {
    id('audio-note').textContent='声音由其他标签页输出，请在启用播放的点歌台调节音量。';
    if (now) id('playing-label').textContent=now.status==='playing'?'其他标签页正在播放':now.reason || '正在点播';
  }
  const check = id('check-output');
  check.hidden = !target;
  disable(check,!online);
  const result = id('output-result');
  if (!target || result.dataset.attempt !== target.attemptId) result.hidden = true;
  renderFox({
    state: online ? state : null, playing, received,
    ended: audio.ended && current?.attemptId === now?.attemptId,
    positionMs: showTime ? elapsed * 1000 : undefined,
    durationMs: showTime ? duration * 1000 : undefined,
  });
  id('audio-note').hidden = target || builtin ? false : !showLocal || Boolean(showTime);
  if (target) id('audio-note').textContent = '声音来自' + platform(target.provider) + '客户端' +
    (target.estimated ? ' · 进度为估算，未收到实时进度' : target.state==='starting' ? ' · 等待回传进度' : '');
  id('progress').hidden = !showTime;
  if (showTime) {
    id('song-progress').max = duration;
    id('song-progress').value = Math.min(duration, Math.max(0, elapsed));
    id('progress-time').textContent = (target?.estimated ? '预计 ' : '') + clockTime(elapsed) + ' / ' + clockTime(duration);
  }
}

async function checkOutput(result,provider,attemptId) {
  result.dataset.attempt = attemptId;
  result.textContent = '正在检测 '+platform(provider)+' 的输出…';
  result.hidden = false;
  try {
    const response = await api('/music/'+provider+'/output',{},13000);
    if (result.dataset.attempt === attemptId) result.textContent = response.detail;
  } catch (error) {
    result.hidden = true;
    throw error;
  }
}
id('check-output').onclick = event => action(event.currentTarget,()=>{
  const target = state.desktopTarget;
  if (target) return checkOutput(id('output-result'),target.provider,target.attemptId);
});
id('test-output').onclick = event => action(event.currentTarget,()=>{
  const key = id('test-provider').value;
  return checkOutput(id('test-output-result'),key,key);
});
id('test-provider').addEventListener('change',()=>{ id('test-output-result').hidden = true; });

function renderProviders() {
  const list = providers();
  if (changed('provider-options',list.map(({id,label})=>[id,label]).concat(state.settings.defaultProvider))) {
    const defaults=id('default-provider'), previousDefault=defaults.value;
    defaults.replaceChildren(...list.map(p=>new Option(p.id === 'local' ? '自动选择' : p.label,p.id)));
    defaults.value=defaults.dataset.edited && list.some(p=>p.id===previousDefault) ? previousDefault : state.settings.defaultProvider;
  }
}

function renderDesktop() {
  const target = state.desktopTarget;
  const allowed = allowedDesktopReports(target);
  id('desktop-target').hidden = !allowed.length;
  const launch = id('desktop-netease');
  const canLaunch = online && target?.provider === 'netease' && target.manual && !target.orphan &&
    target.state === 'awaiting_operator' && state.playing?.status === 'starting' &&
    state.playing.attemptId === target.attemptId && /^[1-9]\d{0,15}$/.test(target.trackId) &&
    Number.isSafeInteger(Number(target.trackId));
  launch.hidden = !canLaunch;
  if (canLaunch) {
    const payload = {type:'song', id:Number(target.trackId), cmd:'play', channel:'webset'};
    launch.href = 'orpheus://' + btoa(JSON.stringify(payload));
  } else launch.removeAttribute('href');
  if (!allowed.length) return;
  id('desktop-target-heading').textContent = target.orphan ? '核对上次播放' : '客户端播放确认';
  id('desktop-title').textContent = byline(target.title, target.artist);
  const detail = target.orphan ? '请核对上次派发的曲目，并确认客户端已暂停或播完。'
    : target.state === 'paused' ? '已确认客户端停声，可以切歌。'
    : target.state === 'playing' ? '已记录人工开播确认。自然结束后请确认播完，切歌前先在客户端暂停。'
    : canLaunch ? '若客户端没开始播放，点「唤起网易云播放」。没有反应可点「打开官方歌曲」手动播放。听到这首歌后再点「已开始」。'
    : '若客户端没开始播放，点「打开官方歌曲」手动播放。听到这首歌后再点「已开始」。';
  id('desktop-detail').textContent = byline(platform(target.provider), target.detail, detail);
  const link = id('desktop-open');
  link.hidden = Boolean(target.orphan);
  const url = officialHref(target.provider, target.url);
  if (url) { link.href = url; link.removeAttribute('aria-disabled'); }
  else { link.removeAttribute('href'); link.setAttribute('aria-disabled', 'true'); }
  for (const button of all('[data-desktop-state]')) disable(button, !online || !allowed.includes(button.dataset.desktopState));
}

let selection;
const queryHint = id('query-hint').textContent;
function clearSelection() {
  selection = null;
  id('query-hint').textContent = queryHint;
}
id('query').addEventListener('input',clearSelection);
function fillQuery(query, track, description) {
  clearSelection();
  id('query').value = query.slice(0,id('query').maxLength).trim();
  if (track) {
    selection = {provider:track.provider || 'local', trackId:track.id};
    id('query-hint').textContent = '已选' + description + '。修改输入后重新搜索。';
  }
  catalog.updateSearch();
  id('query').focus();
}

function queueButton(label, handler, className = 'plain-button', icon) {
  const button = element('button', className, label);
  button.type = 'button';
  if (icon) {
    button.title = label;
    button.setAttribute('aria-label', label);
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'icon');
    svg.setAttribute('aria-hidden', 'true');
    const use = document.createElementNS(svg.namespaceURI, 'use');
    use.setAttribute('href', '/assets/icons.svg#' + icon);
    svg.append(use);
    button.replaceChildren(svg);
  }
  button.addEventListener('click', () => handler(button));
  return button;
}

function queueItem(row,index,rows) {
  const item = element('article','queue-item');
  item.dataset.seq = row.seq;
  item.setAttribute('aria-label', '排号 ' + row.seq);
  const info = element('div','row-info');
  info.append(element('strong','row-title',row.title || row.query || '曲名待查'));
  info.append(element('p','row-meta',byline(row.artist, row.track?.version, platform(row.track?.audioProvider || row.provider), row.requestedBy && row.requestedBy + (row.searchPlan?.random ? ' 随机点歌' : ' 点歌'), queueView === 'queue' && '#'+row.seq)));
  if (row.track?.roamSource) info.append(element('p','row-meta','漫游 · '+row.track.roamSource));
  if (row.track?.corrected) info.append(element('p','row-meta','自动匹配 · 原点歌「'+row.query+'」'));
  if (row.reason) info.append(element('p','row-reason',row.reason));
  if (row.status==='failed' && row.track?.url) {
    const links=element('p','row-meta');
    appendSongLinks(links,row);
    if (links.childElementCount) info.append(links);
  }
  const actions = element('div','row-actions');
  const tone = row.status === 'choice' ? 'caution' : row.status === 'failed' ? 'danger' : ['done','ready','playing'].includes(row.status) ? 'good' : '';
  const estimated = row.status === 'done' && row.reason?.includes('估算');
  actions.append(element('span','tag ' + (estimated ? 'caution' : tone),estimated ? '估算结束' : statusLabel[row.status] || row.status));
  const base = '/queue/' + encodeURIComponent(row.seq);
  if (['received','resolving','choice','ready'].includes(row.status)) {
    for (const [direction,label,neighbor] of [['up','上移',rows[index-1]],['down','下移',rows[index+1]],['top','置顶',index>0 ? rows[0] : null]]) {
      const btn=queueButton(label,b=>action(b,()=>submit(base+'/move',{direction,expectedNeighborSeq:neighbor.seq}),'已调整待播顺序'), 'plain-button', direction);
      btn.disabled=!neighbor;
      actions.append(btn);
    }
    actions.append(queueButton('取消', (btn) => action(btn, () => api(base + '/cancel', {}), '已取消 #' + row.seq), 'plain-button cancel', 'cancel'));
  }
  item.append(element('span','seq',queueView==='queue' ? String(index+1).padStart(2,'0') : '#'+row.seq), info, actions);
  if (row.status === 'choice' || (row.status === 'received' && row.reason)) {
    const choices = element('div','candidate-list');
    const candidates = row.candidates || [];
    const labels = candidates.map((t) => byline(t.title, t.artist, t.version, t.album, t.durationMs && clockTime(t.durationMs / 1000)));
    for (const [index, track] of candidates.entries()) {
      const label = labels[index];
      const text = labels.indexOf(label) === labels.lastIndexOf(label) ? label : byline(label, 'ID ' + track.id);
      choices.append(queueButton(text, (btn) => action(btn, () => api(base + '/choose', { trackId:track.id }), '已为 #' + row.seq + ' 选定版本'), 'button small outline'));
    }
    if (row.status === 'choice' && !row.candidates?.length && ['netease','qqmusic'].includes(row.provider)) {
      const connect=element('a','button small primary','连接音乐平台');
      connect.href='#music';
      choices.append(connect,queueButton('登记已知歌曲', () => { fillQuery(row.query); catalog.registration(true, row.provider); }, 'button small outline'));
    }
    choices.append(queueButton('重新检索', (btn) => action(btn, () => api(base + '/retry',{}), '已请求重新检索 #' + row.seq), 'button small outline'));
    item.append(choices);
  }
  return item;
}

function replaceRows(content, rows) {
  const sameView = content.dataset.view === queueView;
  const animate = sameView && !document.hidden && !id('console-page').hidden
    && !matchMedia('(prefers-reduced-motion: reduce)').matches;
  const positions = new Map();
  const focus = document.activeElement;
  const focusSeq = focus.closest('.queue-item')?.dataset.seq;
  if (animate) {
    for (const old of content.querySelectorAll('.queue-item')) positions.set(old.dataset.seq, old.offsetTop);
  }
  const items = rows.map(queueItem);
  content.replaceChildren(...items);
  content.dataset.view = queueView;
  if (sameView && focusSeq && focus.matches('.plain-button')) {
    const row = items.find(item => item.dataset.seq === focusSeq);
    const buttons = [...(row?.querySelectorAll('.plain-button:enabled') || [])];
    (buttons.find(b => b.title === focus.title) || buttons[0])?.focus({ preventScroll: true });
  }
  if (!animate) return;
  for (const item of items) {
    const top = positions.get(item.dataset.seq);
    const dy = top === undefined ? 10 : top - item.offsetTop;
    if (dy) item.animate([
      { transform: 'translateY(' + dy + 'px)', opacity: top === undefined ? 0 : 1 },
      { transform: 'translateY(0)', opacity: 1 },
    ], { duration: 300, easing: 'cubic-bezier(.2,.8,.25,1)' });
  }
}

function renderQueue() {
  const receipt = id('browser-receipt');
  const order = state.browser?.lastOrder;
  if (changed('browser-receipt',order)) {
    receipt.hidden = !order;
    receipt.textContent = order ? '上次网页点歌 · ' + order.message : '';
    receipt.classList.toggle('warning', !!order && !order.accepted);
  }
  const pending = waitingRows(state);
  const recent = state.recent || [];
  const isQueue = queueView === 'queue';
  id('queue-count').textContent = pending.length;
  id('recent-count').textContent = recent.length;
  id('tab-queue').setAttribute('aria-pressed', String(isQueue));
  id('tab-recent').setAttribute('aria-pressed', String(!isQueue));
  const notice = id('history-cleanup');
  const sweep = state.historyCleanup;
  notice.hidden = isQueue || !sweep;
  if (!notice.hidden) {
    const message = sweep.retry ? '自动清理未完成，下次播完或启动时重试。'
      : `本轮已播完 ${sweep.count} / ${sweep.interval} 首。自动清理后保留最近 ${sweep.keep} 条记录。`;
    if (notice.textContent !== message) notice.textContent = message;
  }
  const rows = isQueue ? pending : recent;
  if (!changed('queue', [queueView, rows])) return;
  const content = id('queue-content');
  if (rows.length) { replaceRows(content, rows); return; }
  content.dataset.view = queueView;
  const empty = element('div','empty');
  empty.append(element('strong','',isQueue ? '还没有待播歌曲' : '暂无近期记录'),
    element('p','',isQueue ? '连接直播间后，发送「点歌 歌名 歌手」即可排队，歌手可省略。' : '播完、跳过、取消和失败的歌曲会显示在这里。'));
  content.replaceChildren(empty);
}

for (const name of ['queue','recent']) {
  id('tab-' + name).addEventListener('click',() => { queueView = name; if (state) renderQueue(); });
}
id('request-form').addEventListener('submit',(event) => {
  event.preventDefault();
  const query = id('query').value.trim();
  if (!query) { notify('请输入歌名。',true); id('query').focus(); return; }
  const chosen = selection;
  const body = { query, literal:true, ...chosen };
  action(event.submitter, async () => {
    const result = await submit('/queue', body);
    if (id('query').value.trim() === query && chosen === selection) {
      clearSelection();
      id('query').value = '';
      catalog.updateSearch();
    }
    queueView = 'queue';
    return result;
  }, (result) => '已加入队列' + (result.seq ? ' · #' + result.seq : ''));
});
id('random-add').onclick = event => action(event.currentTarget,async()=>{
  const result = await submit('/queue',{query:'随机',literal:true});
  queueView = 'queue';
  return result;
}, result=>'随机点歌已排队 · #'+result.seq);
id('sound-check').addEventListener('click',e=>action(e.currentTarget,async()=>{
  await output.enable();
  await submit('/queue',{query:'星轨 SongBox',provider:'local',literal:true});
},'正在试音，请查看直播软件的音量条'));
id('enable-audio').addEventListener('click', () => action(id('enable-audio'), async () => {
  await output.enable();
  await output.poll();
}, '本机音频输出已启用'));
id('toggle-track').addEventListener('click', async()=>{
  if (!output.enabled || !output.active?.started || output.active.done) return;
  try {
    if (audio.paused) await audio.play();
    else audio.pause();
    await output.poll();
  } catch { notify('播放未恢复，请检查浏览器的声音权限',true); }
});
id('dispatch-toggle').addEventListener('click', () => {
  const choice = state?.paused ? 'resume' : 'pause';
  action(id('dispatch-toggle'), () => submit('/player/commands', { action:choice, expectedAttemptId:state.playing?.attemptId || null }),
    choice === 'resume' ? '已继续派歌' : '已暂停派发后续歌曲');
});
id('skip').addEventListener('click', () => {
  const expectedAttemptId = state?.playing?.attemptId;
  if (expectedAttemptId) action(id('skip'), () => submit('/player/commands', { action:'skip', expectedAttemptId }), '已跳过当前曲目');
});
for (const button of all('[data-desktop-state]')) button.addEventListener('click', () => {
  const target = state?.desktopTarget;
  if (!allowedDesktopReports(target).includes(button.dataset.desktopState)) return;
  action(button, () => api('/music/' + target.provider + '/report', { attemptId:target.attemptId, trackId:target.trackId, state:button.dataset.desktopState }), '已记录客户端实际状态');
});
audio.addEventListener('timeupdate', renderAudio);
window.addEventListener('pagehide', () => output.disconnect());
document.addEventListener('visibilitychange', () => {
  output.checkConnection();
  if (document.visibilityState === 'visible') { output.poll(); refresh(); }
});
setInterval(() => output.checkConnection(), 250);
setInterval(() => output.poll(), 700);
setInterval(refresh, 1500);
refresh();

const sizes = ['width','rows','speed','opacity'].map(key=>id('overlay-'+key));
const opacity = id('overlay-opacity');
let editingOpacity = false, savingOpacity = false, pendingOpacity;
let sliderPreview = false;
function opacityStatus(text,error=false) {
  const status = id('opacity-status');
  status.classList.toggle('error',error);
  if (status.textContent!==text) status.textContent=text;
}
function syncOpacity(value) {
  if (editingOpacity || savingOpacity) return;
  if (value==null) {
    opacityStatus('点击保存，同步所有歌单。');
    return;
  }
  if (opacity.value!==String(value)) {
    opacity.value=String(value);
    overlayLink(true);
  }
  opacityStatus('已保存 '+value+'% · '+(value===0?'背景已透明':'无需更换地址'));
}
async function saveOpacity() {
  sliderPreview=false;
  pendingOpacity=Number(opacity.value);
  if (savingOpacity) return;
  savingOpacity=true;
  id('save-opacity').disabled=true;
  // Serialize releases so a delayed write cannot undo a newer slider value.
  try {
    while (pendingOpacity!==undefined) {
      const value=pendingOpacity;
      pendingOpacity=undefined;
      opacityStatus('正在保存…');
      try {
        const result=await api('/overlay/opacity',{opacity:value});
        if (result.overlayOpacity!==value) throw new Error('请重试');
        if (Number(opacity.value)===value) editingOpacity=false;
      } catch {
        editingOpacity=true;
        opacityStatus('未保存，请检查本机连接后重试。',true);
      }
    }
  } finally {
    savingOpacity=false;
    id('save-opacity').disabled=false;
  }
  if (!editingOpacity) {
    syncOpacity(Number(opacity.value));
    await refresh();
  }
}
id('save-opacity').onclick=saveOpacity;
// Returning to the starting value can suppress the range's change event.
// Wait for that event before deciding whether the release needs a save.
function finishSlider() {
  if (sliderPreview) setTimeout(()=>{ if (sliderPreview) void saveOpacity(); },0);
}
opacity.addEventListener('pointerup',finishSlider);
opacity.addEventListener('pointercancel',finishSlider);
opacity.addEventListener('blur',finishSlider);
function overlayLink(save) {
  id('opacity-value').value = opacity.value+'%';
  id('opacity-sample').style.setProperty('--background-opacity',Number(opacity.value)/100);
  const url = new URL('/overlay',location.origin);
  for (const field of sizes) {
    if (!field.value || !field.validity.valid) return;
    if (field.id==='overlay-opacity' && field.value==='100') continue;
    url.searchParams.set(field.id.slice(8),field.value);
  }
  id('overlay-url').value = url.href;
  id('overlay-preview').href = url.href;
  document.querySelector('.overlay-link').href = url.href;
  const [width,rows] = sizes.map(field=>Number(field.value));
  id('overlay-size').textContent = '建议来源尺寸 '+width+' × '+Math.ceil(100+Math.min(21,Math.max(13,(width-56)*.04))*(12.5+rows*3.6))+' 像素。改宽度、行数或速度后，请更新直播姬里的地址。';
  if (save) try { localStorage.setItem('overlay',url.search); } catch {}
}
let saved;
try { saved = new URLSearchParams(localStorage.getItem('overlay')); } catch {}
for (const field of sizes) {
  const key = field.id.slice(8);
  if (saved?.has(key)) field.value = saved.get(key);
  field.addEventListener('input',()=>{
    if (field===opacity) {
      editingOpacity=true;
      sliderPreview=true;
      opacityStatus('预览中，松开滑块即可保存。');
    }
    overlayLink(true);
  });
  field.addEventListener('change',()=>{
    if (!field.value || !field.validity.valid) field.value = field.defaultValue;
    overlayLink(true);
    if (field===opacity) void saveOpacity();
  });
}
overlayLink(false);
id('copy-overlay').onclick = async()=>{
  try { await navigator.clipboard.writeText(id('overlay-url').value); notify('已复制观众点歌单地址'); }
  catch { id('overlay-url').select(); notify('请复制选中的地址'); }
};
