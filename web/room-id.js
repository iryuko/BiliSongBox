// Shared by the console's permission gate and the local settings endpoint.
export function roomNumber(value) {
  if (typeof value!=='string' || value.length>250 || /[\x00-\x1f\x7f]/u.test(value)) return null;
  let room=value.trim();
  if (/^(?:https?:\/\/|live\.bilibili\.com\/)/iu.test(room)) {
    let url;
    try { url=new URL(room.includes('://') ? room : 'https://'+room); } catch {return null;}
    const match=url.pathname.match(/^\/(?:blanc\/)?([1-9]\d*)\/?$/u);
    if (!match || url.hostname!=='live.bilibili.com' || url.port || url.username || url.password) return null;
    room=match[1];
  }
  return /^[1-9]\d{0,18}$/u.test(room) && BigInt(room)<=9223372036854775807n ? room : null;
}
