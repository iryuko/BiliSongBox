import {element} from './view.js';

const id = name => document.getElementById(name);
const batteries = value => value / 100 + ' 电池';
const actions = {credit:'收到',reserve:'旧版预留',release:'旧版退回',charge:'旧版扣除',
  unlock:'已解锁',end:'场次结束',reject:'未计入'};
const time = value => new Date(value).toLocaleString('zh-CN',{hour12:false});

function importControls(api,run,refresh) {
  const tools = id('library-tools');
  const report = id('import-result');
  id('rescan-library').onclick = event => run(event.currentTarget,()=>api('/library/refresh',{}),
    result=>'本地曲库已刷新，共 '+result.count+' 首');
  for (const type of ['files','folder']) {
    const input = id('import-'+type);
    id('pick-'+type).onclick = () => input.click();
    input.onchange = async () => {
      const files = Array.from(input.files);
      input.value = '';
      if (!files.length || tools.ariaBusy==='true') return;
      const songs = files.filter(file=>/\.(mp3|wav|flac|ogg|aac|webm|m4a)$/i.test(file.name));
      let added = 0, duplicates = 0, failed = 0, last = '';
      tools.ariaBusy='true';
      for (const button of tools.querySelectorAll('button')) button.disabled=true;
      try {
        // Send one at a time. Multi-GB folders never need to be buffered by the page.
        for (const [index,file] of songs.entries()) {
          report.textContent = '正在导入 '+(index+1)+' / '+songs.length+' · '+file.name;
          try {
            const result = await api('/library/import',file,180000);
            if (result.duplicate) duplicates++;
            else added++;
          } catch (error) {
            failed++;
            last = file.name+' · '+error.message;
          }
        }
        if (added) await refresh();
      } finally {
        tools.ariaBusy='false';
        for (const button of tools.querySelectorAll('button')) button.disabled=false;
        report.textContent = '已导入 '+added+' 首 · 重复 '+duplicates+' · 失败 '+failed+
          (files.length>songs.length ? ' · 跳过其他文件 '+(files.length-songs.length) : '')+
          (last ? '。'+last : '');
      }
    };
  }
}

function accountBrowser(api) {
  const search=id('gift-search'), filter=id('gift-filter'), list=id('gift-accounts'), status=id('gift-session');
  let page=1, current, version=0, debounce;
  async function load() {
    if (!current || location.hash!=='#gifts') return;
    const request=++version;
    const args=new URLSearchParams({page,q:search.value,filter:filter.value});
    try {
      const data=await api('/gifts/accounts?'+args);
      if (request!==version || data.roomId!==current.roomId) return;
      page=data.page;
      const result = data.total ? '本机累计 · 共 '+data.total+' 位'
        : search.value || filter.value!=='all' ? '没有匹配的观众' : '暂无有效礼物或付费模式下的点歌记录';
      status.textContent=result+(current.waiting ? ' · 等待回执 '+current.waiting+' 条' : '');
      list.replaceChildren(...data.accounts.map(row=>{
        const li=element('li','');
        const title=element('div','account-name',row.username);
        title.append(element('small','', ' #'+row.tag));
        const access = row.host ? '主播免费' : row.unlocked ? '已永久解锁'
          : row.allowed ? '免费可点' : '未解锁，还差 '+batteries(row.remaining);
        li.append(title,element('span','',batteries(row.credited)+' · '),
          element('span',row.allowed?'eligible':'locked',access));
        return li;
      }));
      id('gift-pages').hidden=data.pages<=1;
      id('gift-page').textContent=page+' / '+data.pages;
      id('gift-prev').disabled=page<=1;
      id('gift-next').disabled=page>=data.pages;
    } catch {
      if (request!==version) return;
      list.replaceChildren();
      id('gift-pages').hidden=true;
      status.textContent='暂时无法获取记录，请检查本机连接。';
    }
  }
  function reset() {
    version++;
    page=1;
    list.replaceChildren();
    id('gift-pages').hidden=true;
    status.textContent='正在读取…';
    clearTimeout(debounce);
    debounce=setTimeout(load,150);
  }
  search.oninput=reset;
  filter.onchange=reset;
  id('gift-prev').onclick=()=>{page--;load();};
  id('gift-next').onclick=()=>{page++;load();};
  window.addEventListener('hashchange',load);
  return gifts=>{
    if (current?.roomId!==gifts.roomId) {
      page=1;search.value='';filter.value='all';
      list.replaceChildren();id('gift-pages').hidden=true;status.textContent='';
    }
    current=gifts;
    load();
  };
}

function randomControls(api,run) {
  const form=id('random-form'), source=id('random-source'), playlist=id('random-playlist');
  const recent=id('random-recent'), preview=id('random-preview'), save=id('random-save'), result=id('random-result');
  let edited=false, previous;
  function showOptions() {
    const off=source.value==='off';
    id('random-roam-note').hidden=source.value!=='roam';
    preview.textContent=source.value==='roam'?'预览漫游':'预览歌单';
    playlist.disabled=id('random-custom').hidden=source.value!=='playlist';
    recent.disabled=id('random-options').hidden=preview.hidden=off;
  }
  form.oninput=()=>{
    edited=true;
    showOptions();
    result.textContent='';
  };
  function check(saving) {
    if (form.ariaBusy==='true' || !form.reportValidity()) return;
    const rule={source:source.value,playlistId:playlist.value,
      recent:recent.disabled ? previous?.recent ?? 10 : recent.valueAsNumber};
    run(saving?save:preview,async()=>{
      form.ariaBusy='true';
      for (const input of form.elements) input.disabled=true;
      result.classList.remove('error');
      result.textContent=rule.source==='off'?'正在保存…':rule.source==='roam'?'正在寻找新歌…':'正在读取歌单…';
      try {
        const data=await api(saving?'/random':'/random/preview',rule,15000);
        if (data.playlistId) playlist.value=data.playlistId;
        if (saving) { edited=false; previous=null; }
        const summary=(saving?'已保存 · ':'预览 · ')+data.name;
        if (rule.source==='roam') {
          result.textContent=data.eligible
            ? summary+' · '+data.sources+' 个来源，候选 '+data.eligible+' 首'
            : summary+' · 本轮没有可选的新歌，请稍后再试';
          for (const song of data.samples) {
            const sample=element('span','roam-sample',song.title+' · '+song.artist);
            sample.append(element('small','',song.source));
            result.append(sample);
          }
        } else {
          const songs=data.samples.map(t=>t.title+' · '+t.artist);
          result.textContent=summary+(songs.length
            ? '，共 '+data.total+' 首，符合条件 '+data.eligible+' 首\n'+songs.join('\n') : '');
        }
      } catch(error) {
        result.classList.add('error');
        result.textContent=error.name==='TimeoutError'?'读取超时，请稍后再试':error.message;
        throw error;
      } finally {
        form.ariaBusy='false';
        for (const input of form.elements) input.disabled=false;
        showOptions();
      }
    },saving?'随机点歌设置已保存':'已预览，未加入队列');
  }
  preview.onclick=()=>check(false);
  form.onsubmit=event=>{event.preventDefault();check(true);};
  return rule=>{
    id('random-controls').hidden=!rule;
    if (!rule) return;
    const off=rule.source==='off';
    id('random-summary').textContent=off?'随机点歌已关闭':
      (rule.source==='roam'?'漫游 · ':'弹幕发送')+'「点歌 随机」';
    id('random-add').disabled=off || !!id('random-add').dataset.busy;
    if (edited || form.ariaBusy==='true' || (previous && previous.source===rule.source &&
        previous.playlistId===rule.playlistId && previous.recent===rule.recent)) return;
    previous=rule;
    source.value=rule.source;
    playlist.value=rule.playlistId;
    recent.value=rule.recent;
    showOptions();
  };
}

export function mountStudio(api,run,refresh) {
  const renderAccounts=accountBrowser(api);
  const renderRandom=randomControls(api,run);
  importControls(api,run,refresh);
  const form = id('gift-form'), price = id('gift-price'), mode = form.elements.giftMode;
  const limit = id('per-user-limit');
  const badge = id('gift-state'), signal = id('gift-connection-status'), note = id('gift-message');
  let previous, edited=false, lastLedger;
  function showOptions() {
    if (edited) {
      badge.textContent = '更改待保存';
      badge.className = 'tag caution';
    }
    price.disabled = mode.value==='free';
    id('gift-threshold').hidden = price.disabled;
    const blocked = location.hash==='#connect' && !price.disabled && !previous?.connected;
    id('save-gifts').disabled = blocked || !!id('save-gifts').dataset.busy;
    note.textContent = price.disabled ? '' : !previous?.connected
      ? '礼物通道未连接。启用付费后观众暂时无法点歌，请先连接 B 站弹幕与礼物。'
      : !previous.giftReceived ? '已解锁的观众可以点歌。尚未收到本次连接的有效礼物，请先核对项目权限。'
      : '已收到有效礼物。观众达标后直接发送点歌弹幕即可。';
    if (blocked) note.textContent='请先接通上方官方礼物通道，再保存付费规则。已保存的规则保持不变。';
    note.hidden = !note.textContent;
    note.classList.toggle('gift-warning', !previous?.connected);
  }
  form.oninput = () => {edited=true;showOptions();};
  form.onsubmit = event => {
    event.preventDefault();
    const giftPrice = price.disabled ? previous?.price || 300 : Math.round(price.valueAsNumber*100);
    const giftMode = mode.value;
    const perUserLimit = limit.valueAsNumber;
    run(id('save-gifts'),async()=>{
      await api('/gifts',{giftMode,giftPrice,perUserLimit});
      edited=false;
    },'点歌规则已保存');
  };
  return state => {
    renderRandom(state.random);
    const gifts = state.gifts;
    if (!gifts) return;
    const connected = gifts.verified && state.source.channels.openlive.status==='connected';
    previous={...gifts,connected};
    if (!edited) {
      mode.value=gifts.mode;
      price.value=String(gifts.price/100);
      limit.value=String(gifts.perUserLimit);
    }
    const free = gifts.mode==='free';
    const ready = connected && gifts.giftReceived;
    badge.textContent = free ? '当前免费' : '当前付费 · '+batteries(gifts.price);
    badge.className = 'tag '+(free||ready?'good':'caution');
    showOptions();
    signal.textContent = !connected ? '礼物未连接' : !ready ? '已连接 · 等待有效礼物' : '已收到有效礼物';
    signal.className = 'tag '+(ready?'good':'caution');
    id('gift-summary').textContent = free ? '免费' : !connected ? '付费 · 未连接' : '付费 · '+batteries(gifts.price);
    const key = JSON.stringify(gifts);
    if (key===lastLedger) return;
    lastLedger=key;
    id('gift-count').textContent = gifts.unlockedCount+' 人已解锁';
    renderAccounts(gifts);
    id('gift-transactions').replaceChildren(...gifts.transactions.map(row=>
      element('li','',[time(row.at),row.username,actions[row.type],row.amount ? batteries(row.amount) : '',
        row.seq ? '#'+row.seq : '',row.reason].filter(Boolean).join(' · '))));
  };
}
