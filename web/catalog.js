import { byline, element, officialHref, providerLabel, sleeve } from './view.js';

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
    const tracks = new Map();
    for (const track of [...catalogs.flatMap(c => c?.tracks || []), ...this.localTracks]) {
      tracks.set(JSON.stringify([track.title, track.artist, track.version, track.album]), track);
    }
    const message = catalogs.map(c => c?.error).filter(Boolean).join(' ');
    const key = JSON.stringify([[...tracks.values()], message]);
    if (this.viewKey === key) return;
    this.viewKey = key;
    id('library-count').textContent = tracks.size + ' 首';
    id('library-note').textContent = message || (tracks.size ? '点选已登记或本机的曲目可填入歌名，也可以直接点其他歌。' : '输入歌名即可从已连接的平台查歌。');
    id('catalog-tracks').replaceChildren(...[...tracks.values()].map((track) => {
      const button = element('button', 'track');
      button.type = 'button';
      button.setAttribute('aria-label', '填入' + track.title);
      const info = element('span');
      info.append(element('strong', '', track.title));
      const line = byline(track.artist, track.version, track.album);
      if (line) info.append(element('small', '', line));
      const arrow = element('em', '', '↖');
      arrow.setAttribute('aria-hidden', 'true');
      button.append(sleeve(track.title), info, arrow);
      button.addEventListener('click', () => {
        this.fillQuery([track.title, track.artist].filter(Boolean).join(' '));
      });
      return button;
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
