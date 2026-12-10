import { unzipSync } from 'node:zlib';

const MAX_BYTES = 4 * 1024 * 1024;
const MAX_PACKETS = 4096;
const HEADER = 16;

export function outbound(op, body = '') {
  const data = Buffer.from(body, 'utf8');
  const header = Buffer.alloc(HEADER);
  header.writeUInt32BE(HEADER + data.length, 0);
  header.writeUInt16BE(HEADER, 4);
  header.writeUInt16BE(1, 6);
  header.writeUInt32BE(op, 8);
  header.writeUInt32BE(1, 12);
  return Buffer.concat([header, data]);
}

// One WebSocket message may contain several packets, including compressed packet groups.
export function readPackets(input, receive) {
  if (!(input instanceof ArrayBuffer) && !Buffer.isBuffer(input)) throw new Error('预期二进制协议包');
  const frame = Buffer.from(input);
  if (!frame.length || frame.length > MAX_BYTES) throw new Error('协议包大小异常');
  let inflated = 0, packets = 0;
  function read(buffer, depth) {
    let at = 0;
    while (at < buffer.length) {
      if (++packets > MAX_PACKETS || at + HEADER > buffer.length) throw new Error('协议包边界异常');
      const length = buffer.readUInt32BE(at);
      const header = buffer.readUInt16BE(at + 4);
      const version = buffer.readUInt16BE(at + 6);
      const operation = buffer.readUInt32BE(at + 8);
      if (header !== HEADER || length < header || length > buffer.length - at) throw new Error('协议包长度异常');
      const body = buffer.subarray(at + header, at + length);
      if (version === 0 || version === 1) {
        receive(operation, body);
      } else if (version === 2 && depth < 2 && inflated < MAX_BYTES) {
        const uncompressed = unzipSync(body, { maxOutputLength: MAX_BYTES - inflated });
        inflated += uncompressed.length;
        read(uncompressed, depth + 1);
      } else {
        throw new Error('压缩版本或展开大小异常');
      }
      at += length;
    }
  }
  read(frame, 0);
}

export function approvedSocket(link) {
  if (typeof link !== 'string') return false;
  try {
    const url = new URL(link);
    return url.protocol === 'wss:' && !url.username && !url.password && !url.hash
      && /\.(?:bilibili\.com|biliapi\.com|biliapi\.net)$/.test(url.hostname);
  } catch {
    return false;
  }
}
