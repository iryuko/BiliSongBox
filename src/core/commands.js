const platforms = new Map([
  ['qq', 'qqmusic'],
  ['wy', 'netease'],
  ['网易云', 'netease'],
  ['qq音乐', 'qqmusic'],
  ['本地', 'local'],
]);

export function parseCommand(text, defaultProvider) {
  if (typeof text !== 'string' || text.length > 512) return null;
  const match = /^点歌\s*(.+)$/u.exec(text.trim());
  if (!match) return null;
  let query = match[1].trim();
  let provider = defaultProvider;
  const prefix = /^(\S+)\s+(.+)$/u.exec(query);
  if (prefix && platforms.has(prefix[1].toLowerCase())) {
    provider = platforms.get(prefix[1].toLowerCase());
    query = prefix[2].trim();
  }
  return query && query.length <= 180 ? { provider, query } : null;
}

export function normalize(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\s+/gu, ' ')
    .trim();
}

function titleForms(track) {
  const title = normalize(track.title);
  const version = normalize(track.version);
  const base = title
    .replace(
      /\s*[(【\[][^)】\]]*(?:live|现场|伴奏|remix|翻唱|重制|acoustic|remaster)[^)】\]]*[)】\]]$/iu,
      '',
    )
    .trim();
  return new Set(
    [title, base, version && title + ' ' + version, version && title + ' (' + version + ')'].filter(
      Boolean,
    ),
  );
}

export function matchTracks(query, results) {
  const text = normalize(query);
  const unique = new Map();
  const explicit = /^(.+?)\s+-\s+(.+)$/u.exec(text);
  for (const track of results) {
    if (!track || track.id == null || !track.title) continue;
    const names = titleForms(track);
    const artist = normalize(track.artist);
    const artists = new Set([artist, ...artist.split(/\s*[,、/&]\s*/u)].filter(Boolean));
    let matches = explicit && names.has(explicit[1]) && artists.has(explicit[2]);
    if (!explicit) {
      matches =
        names.has(text) ||
        [...names].some((title) => [...artists].some((singer) => title + ' ' + singer === text));
    }
    if (matches) unique.set(String(track.id), { ...track, id: String(track.id) });
  }
  return [...unique.values()].slice(0, 25);
}
