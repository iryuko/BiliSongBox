import { randomUUID } from 'node:crypto';

const maxBytes = 4 * 1024 * 1024;
const asset = /^(p\d{1,3})(\/(?:[\w=-]+\/)*[\w=-]+\.(?:jpe?g|png|webp))$/i;

// Keep only the CDN image identifier, without signed parameters or credentials.
export function neteaseArtworkKey(value) {
  if (typeof value !== 'string' || value.length > 1024) return;
  let url;
  try { url = new URL(value); } catch { return; }
  const host = /^(p\d{1,3})\.music\.126\.net$/.exec(url.hostname);
  if (!host || !['http:', 'https:'].includes(url.protocol) || url.port || url.username || url.password) return;
  const key = host[1] + url.pathname;
  if (asset.test(key)) return key;
}

function imageType(bytes) {
  if (bytes.length < 16 || bytes.length > maxBytes) return;
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.toString('hex', 0, 8) === '89504e470d0a1a0a') return 'image/png';
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
}

async function embedded(file) {
  if (!file) return;
  const {parseFile, selectCover} = await import('music-metadata');
  const {common} = await parseFile(file, {maxMemoryAllocation: 2 * maxBytes, maxMetadataEntries: 2048});
  const pictures = common.picture?.filter(({data, format}) => data.byteLength <= maxBytes &&
    imageType(Buffer.from(data.buffer, data.byteOffset, data.byteLength)) === format);
  const cover = selectCover(pictures);
  if (cover) return {type: cover.format, bytes: Buffer.from(cover.data)};
}

async function download(key, fetchImpl, signal) {
  const [,host,path] = asset.exec(key);
  const url = new URL('https://' + host + '.music.126.net' + path + '?param=320y320');
  const response = await fetchImpl(url, {
    redirect: 'error', credentials: 'omit', signal,
    headers: {accept: 'image/jpeg,image/png,image/webp', 'accept-encoding': 'identity'},
  });
  // Some NetEase CDN nodes label a standard JPEG as image/jpg.
  const declared = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  const type = declared === 'image/jpg' ? 'image/jpeg' : declared;
  if (response.status !== 200 || response.redirected || !['image/jpeg','image/png','image/webp'].includes(type)
      || Number(response.headers.get('content-length')) > maxBytes) {
    await response.body?.cancel();
    return;
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > maxBytes) return;
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks, size);
  if (imageType(bytes) === type) return {type, bytes};
}

function playingSource(row, local) {
  if (!row?.attemptId || !row.track || !['starting','playing'].includes(row.status)) return;
  let source;
  if (local.builtin || row.provider === 'local') {
    const {job} = local;
    if (job?.action !== 'play' || job.attemptId !== row.attemptId ||
        job.trackId !== row.track.id || !local.live()) return;
    source = local.artwork;
    if (source?.fileId) return source;
  } else if (row.provider === 'netease') {
    source = {neteaseId: row.track.id, artworkKey: row.track.artworkKey};
  }
  if (/^[1-9]\d{0,15}$/.test(source?.neteaseId) && typeof source.artworkKey === 'string'
      && source.artworkKey.length <= 1024 && asset.test(source.artworkKey)) return source;
}

// One lazy read for the console and OBS. Only a matching, still-current
// playback can use the opaque address, including after an asynchronous read.
export function createArtwork({local, current, fetchImpl = fetch}) {
  let active;
  function entry(row) {
    const source = playingSource(row, local);
    const id = source && [row.attemptId, source.fileId, source.neteaseId, source.artworkKey].join(':');
    if (active?.id !== id) {
      active?.controller.abort();
      active = source && {id, source, key: randomUUID(), controller: new AbortController()};
    }
    return active;
  }
  async function load({source, controller}) {
    if (source.fileId) return embedded(local.mediaPath(source.fileId));
    return download(source.artworkKey, fetchImpl, AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]));
  }
  return {
    url(row) {
      const item = entry(row);
      return item ? '/api/v1/artwork/' + item.key : null;
    },
    async serve(req, res) {
      res.set({'Cross-Origin-Resource-Policy':'same-origin', 'Cache-Control':'no-store', 'X-Content-Type-Options':'nosniff'});
      const item = entry(current());
      if (!item || req.params.key !== item.key || req.url.includes('?') || req.headers['sec-fetch-site'] === 'cross-site')
        return res.status(404).end();
      item.task ??= load(item).catch(() => null);
      const image = await item.task;
      if (entry(current()) !== item) return res.status(404).end();
      if (!image) return res.status(204).end();
      res.type(image.type).send(image.bytes);
    },
  };
}
