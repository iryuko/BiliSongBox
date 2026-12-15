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

const variant = /(?:\blive\b|现场|伴奏|remix|翻唱|重制|acoustic|remaster|cover|instrumental|纯音乐|翻自|二创|降调|升调|加速版|慢速版|慢放版|\bslowed\b|\b(?:sped|speed)\s*up\b|\bnightcore\b|钢琴版|抖音版)/iu;
const compact = value => normalize(value).replace(/[\s'’"“”‘’.,!！?？、。:·()[\]【】《》-]+/gu, '');
const same = (a,b) => a === b || (!!compact(a) && compact(a) === compact(b));

// Only compare whole names. A short string inside a longer title or an album
// name is not evidence of a match. Keep platform order within each tier.
function rank(text, track) {
  const title = normalize(track.title);
  const version = normalize(track.version);
  const artist = normalize(track.artist);
  const artists = [artist,...artist.split(/\s*[,、/&;]\s*/u)].filter(Boolean);
  const names = [title, version && title+' '+version].filter(Boolean);
  const base = title.replace(/\s*[(【\[]([^)】\]]+)[)】\]]$/u,
    (all, tag) => variant.test(tag) ? '' : all).trim();
  if (base && base !== title) names.push(base);
  const explicit = /^(.+?)\s+-\s+(.+)$/u.exec(text);
  let requested = text, specified = false;
  if (explicit && !same(title,text)) {
    if (!artists.some(a=>same(a,explicit[2]))) return;
    requested = explicit[1];
    specified = true;
  } else if (!names.some(n=>same(n,text))) {
    const words = text.split(' ');
    const full = names.find(n=>words.slice(1).some((_,i)=>{
      const left = words.slice(0,i+1).join(' ');
      const right = words.slice(i+1).join(' ');
      return artists.some(a=>(same(n,left) && same(a,right)) || (same(a,left) && same(n,right)));
    }));
    if (!full) return;
    requested = full;
    specified = true;
  }
  if (!names.some(n=>same(n,requested))) return;
  const exact = same(title,requested);
  const versionWanted = variant.test(requested);
  const derivative = [2,3].includes(track.originCoverType) || variant.test(version) ||
    variant.test(normalize(track.album)) || base !== title;
  // Recognised covers never silently stand in for a title-only request.
  if (derivative && !specified && !versionWanted && track.provider) return;
  return (track.registered ? 1 : 0) + (exact ? 20 : 0) +
    (track.originCoverType === 1 ? 10 : 0) - (derivative && !versionWanted ? 40 : 0);
}

export function matchTracks(query, results) {
  const text = normalize(query);
  const unique = new Map();
  for (const track of results) {
    if (!track || track.id == null || !track.title) continue;
    const score = rank(text,track);
    if (score === undefined) continue;
    const id = String(track.id);
    if (!unique.has(id) || unique.get(id).score < score)
      unique.set(id, {score,track:{...track,id}});
  }
  return [...unique.values()].sort((a,b)=>b.score-a.score).slice(0,25).map(x=>x.track);
}
