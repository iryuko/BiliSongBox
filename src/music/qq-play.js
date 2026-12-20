import {randomInt, randomUUID} from 'node:crypto';

const validMID = id => typeof id==='string' && /^[a-zA-Z0-9]{14}$/.test(id);
const mediaName = /^(?:C400[a-zA-Z0-9]{14}\.m4a|M(?:500|800)[a-zA-Z0-9]{14}\.mp3)$/;

export function qqAudioURL(value,base) {
  const url=new URL(value,base);
  if (!['http:','https:'].includes(url.protocol) || url.port || url.username || url.password ||
      !(url.hostname==='aqqmusic.tc.qq.com' || /^[a-z0-9-]+\.stream\.qqmusic\.qq\.com$/.test(url.hostname)))
    throw new Error('QQ 音乐音频地址无效');
  url.protocol='https:';
  return url;
}

// QQ's search Key is never a playback credential. Ask the web player for
// this MID only. Electron sends its own QQ site session, Node is a guest.
export async function lookupQQ(id,fetchImpl,signal,session=false) {
  signal.throwIfAborted();
  if (!validMID(id)) return null;
  const url=new URL('https://u.y.qq.com/cgi-bin/musicu.fcg');
  url.searchParams.set('data',JSON.stringify({
    comm:{ct:24,cv:0,format:'json',platform:'yqq.json',needNewCode:1},
    play:{module:'vkey.GetVkeyServer',method:'CgiGetVkey',param:{
      guid:String(randomInt(1000000000,10000000000)),songmid:[id],songtype:[0],loginflag:session?1:0,platform:'20'}},
    info:{module:'music.pf_song_detail_svr',method:'get_song_detail_yqq',param:{song_mid:id}}
  }));
  const response=await fetchImpl(url.href,{credentials:session?'include':'omit',redirect:'error',
    cache:'no-store',headers:{accept:'application/json'},signal});
  if (!response.ok) throw new Error('QQ 音乐音频请求失败');
  const {code,play,info}=await response.json();
  signal.throwIfAborted();
  if (code!==0 || play?.code!==0 || info?.code!==0) throw new Error('QQ 音乐未返回播放信息');
  const item=play.data?.midurlinfo?.[0], track=info.data?.track_info;
  // Never use a preview, a different song's reply, or an arbitrary URL.
  // Song and media MIDs may legitimately differ (e.g. album reissues).
  if (track?.mid!==id || item?.songmid!==id || item.result!==0 || !item.purl ||
      !Number.isSafeInteger(track.interval) || track.interval<=0 || track.interval>86400 ||
      !mediaName.test(item.filename) || item.filename.slice(4,18)!==track.file?.media_mid ||
      typeof item.purl!=='string' || item.purl.split('?')[0]!==item.filename ||
      !Array.isArray(play.data.sip)) return null;
  for (const host of play.data.sip) {
    try {
      const audio=qqAudioURL(item.purl,host);
      if (audio.pathname==='/'+item.filename)
        return {id,url:audio.href,durationMs:track.interval*1000};
    } catch { /* Ignore non-media hosts in the player response. */ }
  }
  return null;
}

// The desktop parent and its service share a private process pipe. No
// renderer, snapshot, history record or public API gets the temporary URL.
export function desktopQQ(channel,id,signal) {
  signal.throwIfAborted();
  if (!validMID(id) || !channel.connected) return Promise.resolve(null);
  const requestId=randomUUID();
  return new Promise((resolve,reject)=>{
    function finish(value) {
      channel.off('message',reply);
      channel.off('disconnect',closed);
      signal.removeEventListener('abort',closed);
      if (signal.aborted) reject(signal.reason);
      else resolve(value);
    }
    const reply=msg=>{
      if (msg?.type==='qq-audio' && msg.requestId===requestId) finish(msg.entry);
    };
    const closed=()=>finish(null);
    channel.on('message',reply);
    channel.once('disconnect',closed);
    signal.addEventListener('abort',closed,{once:true});
    channel.send({type:'qq-song',id,requestId},err=>{if (err) closed();});
  });
}
