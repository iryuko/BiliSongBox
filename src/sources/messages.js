// Node 24 exposes the source token to the JSON reviver before an int64 loses precision.
export function parseJson(text) {
  return JSON.parse(text, (_key, value, context) => {
    if (typeof value === 'number' && Number.isInteger(value) && !Number.isSafeInteger(value)) {
      return context.source;
    }
    return value;
  });
}

export function positiveInt64(value, name) {
  if (typeof value === 'number' && !Number.isSafeInteger(value)) throw new Error(name + '请按十进制文本填写');
  const id = String(value ?? '').trim();
  if (!/^[1-9]\d{0,18}$/.test(id) || BigInt(id) > 9223372036854775807n) {
    throw new Error(name + '需要有效的正整数');
  }
  return id;
}

function identifier(value) {
  if (Number.isSafeInteger(value)) return String(value);
  return typeof value === 'string' ? value.trim() : '';
}

function timestamp(value) {
  const ms = Number(value);
  return Number.isSafeInteger(ms) && ms > 0 ? ms : null;
}

function event(id, roomId, userId, username, text, time) {
  if (!id || id.length > 512 || typeof text !== 'string' || !text.trim() || text.length > 8192) {
    throw new Error('弹幕缺少有效的消息标识或正文');
  }
  return { id, roomId, userId: identifier(userId), username: typeof username === 'string' ? username : '',
    text, timestamp: time };
}

export function officialMessage(message, roomId) {
  if (message?.cmd !== 'LIVE_OPEN_PLATFORM_DM') return null;
  const data = message.data;
  if (!data || data.room_id == null) throw new Error('弹幕缺少房间号');
  if (identifier(data.room_id) !== roomId || data.dm_type !== 0) return null;
  const time = timestamp(Number(data.timestamp) * 1000);
  if (!time) throw new Error('弹幕缺少有效的秒级时间戳');
  return event(identifier(data.msg_id), roomId, data.open_id, data.uname, data.msg, time);
}

// A web DANMU_MSG has no room ID in its info array. The room on a fan medal is unrelated.
// Accept a recording only when its exporter includes the receiving room on the record.
function webMessage(message, roomId, positionId) {
  const rooms = [message._roomid, message.roomid, message.room_id, message.roomId].filter(id => id != null);
  if (!rooms.length) throw new Error('网页弹幕记录缺少接收房间号');
  if (rooms.some(id => identifier(id) !== roomId)) return null;
  const info = message.info;
  if (!Array.isArray(info) || !Array.isArray(info[0]) || !Array.isArray(info[2])) throw new Error('网页弹幕字段不完整');
  const [meta, text, viewer] = info;
  if (![1, 4, 5].includes(meta[1]) || (meta[9] ?? 0) !== 0 || (meta[12] ?? 0) !== 0) return null;
  let time = timestamp(meta[4]);
  if (time && time < 10_000_000_000) time *= 1000; // Older exporters use seconds.
  const uid = identifier(viewer[0]);
  // rnd may be 0 or repeated and has no documented equivalence to an Open Live msg_id.
  return { ...event(positionId, roomId, uid && uid !== '0' ? 'uid:' + uid : '', viewer[1], text, time),
    idKind: 'local', logFormat: 'danmu-msg' };
}

export function logMessage(message, roomId, positionId) {
  if (message?.cmd === 'LIVE_OPEN_PLATFORM_DM') {
    const value = officialMessage(message, roomId);
    return value && { ...value, idKind: 'platform', logFormat: 'openlive' };
  }
  if (typeof message?.cmd === 'string' && /^DANMU_MSG(?::\d+)*$/u.test(message.cmd)) return webMessage(message, roomId, positionId);
  if (message?.cmd !== undefined || message?.level !== undefined || message?.severity !== undefined) return null;
  if (message?.type !== undefined && !['danmaku', 'danmu', 'chat', 'comment', 'text', '弹幕'].includes(message.type)) return null;
  if (!message || !identifier(message.roomId)) throw new Error('记录缺少房间号');
  if (identifier(message.roomId) !== roomId) return null;
  const platformId = message.idKind !== 'local' && identifier(message.id);
  return { ...event(platformId || positionId, roomId, message.userId, message.username, message.text, timestamp(message.timestamp)),
    idKind: platformId ? 'platform' : 'local', logFormat: 'jsonl' };
}

// DanmuLog's Log and Data files bind one room and one local calendar date in their filename.
export function danmuLogFile(filename) {
  const m = /^(Log|Data)-([1-9]\d{0,18})-(\d{4})(\d{2})(\d{2})\.txt$/iu.exec(filename);
  return m && { type: m[1].toLowerCase(), room: m[2], date: `${m[3]}-${m[4]}-${m[5]}` };
}

export function logLine(text, roomId, positionId, pluginFile) {
  if (!text) return null;
  const json = text.startsWith('{') ? parseJson(text) : null;
  if (json && (json.cmd !== undefined || json.roomId !== undefined)) return logMessage(json, roomId, positionId);
  if (pluginFile) {
    if (pluginFile.room !== roomId) return null;
    let clock, username, body;
    if (pluginFile.type === 'log') {
      if (text.startsWith('【留言】')) return null;
      const m = /^【弹幕】(\d{2}:\d{2}:\d{2}\.\d{3}) : (.{1,128}?) 说：(.+)$/u.exec(text);
      if (!m) throw new Error('未识别弹幕姬普通弹幕行');
      [, clock, username, body] = m;
    } else {
      const data = json;
      if (data?.Type === '留言') return null;
      if (data?.Type !== '弹幕' || data.SCTime !== 0 || typeof data.Uname !== 'string') throw new Error('未识别弹幕姬字幕记录');
      ({ TimeStamp: clock, Uname: username, Comment: body } = data);
    }
    if (typeof clock !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d\.\d{3}$/u.test(clock)) throw new Error('弹幕姬记录时间无效');
    const time = timestamp(Date.parse(pluginFile.date + 'T' + clock));
    return { ...event(positionId, roomId, '', username, body, time), idKind: 'local', logFormat: 'danmulog' };
  }
  return logMessage(json, roomId, positionId);
}
