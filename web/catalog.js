import { byline, element, officialHref, providerLabel } from './view.js';

const id = (name) => document.getElementById(name);
const isDesktop = (provider) => provider === 'netease' || provider === 'qqmusic';

export class Catalog {
  constructor(api, { fillQuery, run }) {
    this.api = api;
    this.fillQuery = fillQuery;
    this.run = run;
    this.provider = null;
    this.platforms = [];
    this.localTracks = [];
    this.cache = new Map();
    id('library-filter').addEventListener('input', () => this.render());
    id('catalog-provider').addEventListener('change', () => {
      this.selectPlatform(id('catalog-provider').value);
    });
    id('query').addEventListener('input', () => this.updateSearch());
    id('toggle-register').addEventListener('click', () => this.registration(id('catalog-form').hidden));
    id('catalog-form').addEventListener('submit', (event) => {
      event.preventDefault();
      const provider = this.provider;
      const body = { url: id('catalog-url').value.trim(), title: id('catalog-title').value.trim(), artist: id('catalog-artist').value.trim() };
      const version = id('catalog-version').value.trim();
      const album = id('catalog-album').value.trim();
      const duration = id('catalog-duration').valueAsNumber;
      if (version) body.version = version;
      if (album) body.album = album;
      if (Number.isFinite(duration)) body.durationMs = Math.round(duration * 1000);
      this.run(event.submitter, async () => {
        await this.api('/music/' + provider + '/catalog', body);
        this.cache.delete(provider);
        if (this.provider === provider) {
          id('catalog-form').reset();
          this.registration(false);
        }
        await this.load(provider);
      }, '已保存歌曲链接');
    });
  }

  registration(open, provider) {
    if (provider && provider !== this.provider) this.selectPlatform(provider);
    id('catalog-form').hidden = !open;
    id('toggle-register').setAttribute('aria-expanded', String(open));
    if (open) {
      id('library-heading').closest('details').open = true;
      const query = id('query').value.trim();
      if (!id('catalog-title').value && !/\s/u.test(query)) id('catalog-title').value = query;
      id('catalog-url').focus();
    }
  }

  selectPlatform(provider) {
    this.provider = provider;
    id('catalog-provider').value = provider || '';
    id('catalog-form').reset();
    this.registration(false);
    this.updateSearch();
  }

  show(providers, preferred, localTracks) {
    const platforms = providers.map(p => p.id).filter(isDesktop);
    this.localTracks = localTracks || [];
    if (platforms.join() !== this.platforms.join()) {
      this.platforms = platforms;
      id('desktop-library').hidden = !platforms.length;
      id('catalog-provider').replaceChildren(...platforms.map(p => new Option(providerLabel[p], p)));
      this.selectPlatform(platforms.includes(preferred) ? preferred : platforms[0]);
    }
    for (const provider of platforms) {
      const cached = this.cache.get(provider);
      if (!cached || (!cached.loading && Date.now() - cached.at > 12000)) this.load(provider);
    }
    this.render();
  }

  async load(provider) {
    const cached = this.cache.get(provider) || {};
    cached.at = Date.now();
    cached.loading = true;
    this.cache.set(provider, cached);
    try {
      const { tracks } = await this.api('/music/' + provider + '/catalog');
      cached.tracks = tracks || [];
      cached.error = '';
    } catch (error) {
      cached.error = providerLabel[provider] + '已登记曲目读取失败。' + error.message;
    } finally {
      cached.loading = false;
      if (this.cache.get(provider) === cached) this.render();
    }
  }

  render() {
    const catalogs = this.platforms.map(p => this.cache.get(p));
    const tracks = [...catalogs.flatMap(c => c?.tracks || []), ...this.localTracks];
    const message = catalogs.map(c => c?.error).filter(Boolean).join(' ');
    const filter = id('library-filter').value.normalize('NFKC').trim().toLowerCase();
    const key = JSON.stringify([tracks, message, filter]);
    if (this.viewKey === key) return;
    this.viewKey = key;
    id('library-count').textContent = tracks.length + ' 首';
    id('library-note').textContent = message || (tracks.length ? '点选曲目后点击「加入队列」，即可指定这个版本。' : '输入歌名即可从已连接的平台查歌。');
    const description = track => byline(providerLabel[track.provider || 'local'], track.artist, track.version, track.album);
    const label = track => JSON.stringify([track.title,description(track)]);
    const counts = new Map();
    for (const track of tracks) counts.set(label(track),(counts.get(label(track)) || 0)+1);
    const results = tracks.filter(track =>
      [track.title,description(track),track.id].join(' ').normalize('NFKC').toLowerCase().includes(filter));
    if (filter) id('library-count').textContent = results.length + ' / ' + tracks.length + ' 首';
    id('catalog-tracks').replaceChildren(...results.map((track) => {
      const button = element('button', 'track');
      button.type = 'button';
      button.setAttribute('aria-label', '填入' + track.title);
      const info = element('span');
      info.append(element('strong', '', track.title));
      const tag = counts.get(label(track)) > 1 ? '#' + (track.provider ? track.id : track.id.slice(0,8)) : '';
      const line = byline(description(track),tag);
      info.append(element('small', '', line));
      button.setAttribute('aria-description',line);
      const arrow = element('em', '', '↖');
      arrow.setAttribute('aria-hidden', 'true');
      button.append(info, arrow);
      button.addEventListener('click', () => {
        this.fillQuery([track.title, track.artist].filter(Boolean).join(' '), track, line);
      });
      if (!track.imported) return button;
      const item = element('div','imported-track');
      const remove = element('button','button small outline','移除');
      remove.type = 'button';
      remove.setAttribute('aria-label','移除'+track.title+'的副本');
      remove.onclick = () => {
        if (confirm('从点歌机移除《'+track.title+'》的副本？原文件将保留。\n'+line))
          this.run(remove,()=>this.api('/library/remove',{id:track.id}),'已移除曲库副本');
      };
      item.append(button,remove);
      return item;
    }));
  }

  updateSearch() {
    clearTimeout(this.searchTimer);
    const link = id('official-search');
    link.removeAttribute('href');
    link.setAttribute('aria-disabled', 'true');
    link.title = '在点歌框输入歌名后可前往官网搜索';
    const provider = this.provider;
    const query = id('query').value.trim();
    if (!isDesktop(provider) || !query) return;
    this.searchTimer = setTimeout(async () => {
      try {
        const { url } = await this.api('/music/' + provider + '/search-link?q=' + encodeURIComponent(query));
        const href = officialHref(provider, url);
        if (!href || provider !== this.provider || id('query').value.trim() !== query) return;
        link.href = href;
        link.removeAttribute('aria-disabled');
        link.title = '在' + providerLabel[provider] + '搜索「' + query + '」';
      } catch (error) {
        if (provider === this.provider && id('query').value.trim() === query) link.title = error.message;
      }
    }, 200);
  }
}
