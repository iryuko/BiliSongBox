import {randomBytes} from 'node:crypto';
import {WebSocket,WebSocketServer} from 'ws';

// One built-in player, one loopback-only output. No playlist, account or media URL
// crosses this channel. A slow client must never build up delayed audio.
const blockBytes = 2048 * 2 * Float32Array.BYTES_PER_ELEMENT;
const states = new Set(['ready','blocked','unsupported','signal','silent']);
export function createBroadcast(local,store) {
  const server = new WebSocketServer({noServer:true,maxPayload:blockBytes});
  let key=store.setting('broadcastKey',null);
  let publisher, listener;
  function link() {
    if (!key) {
      const value=randomBytes(32).toString('base64url');
      store.setSetting('broadcastKey',value);
      key=value;
    }
    return {key};
  }
  function send(peer,message) {
    if (peer?.readyState===WebSocket.OPEN && peer.bufferedAmount<blockBytes*4)
      peer.send(message);
  }
  function attach(req,socket,head,role) {
    server.handleUpgrade(req,socket,head,ws=>{
      ws.on('error',()=>ws.terminate());
      const expiry=setTimeout(()=>ws.terminate(),4500);
      ws.on('close',()=>{
        clearTimeout(expiry);
        if (ws===listener) {
          listener=null;
          send(publisher,'waiting');
        }
        if (ws===publisher) {
          publisher=null;
          send(listener,'reset');
        }
      });
      ws.once('message',(raw,binary)=>{
        clearTimeout(expiry);
        const credential=raw.toString();
        if (binary || (role==='send' ? !local.owns(credential) : credential!==key))
          return ws.close(1008);
        if (role==='listen') {
          if (listener?.readyState===WebSocket.OPEN) return ws.close(1013);
          listener=ws;
          ws.on('message',(data,binary)=>{
            const state=data.toString();
            if (ws!==listener || binary || !states.has(state)) return ws.close(1008);
            ws.status=state;
            send(publisher,state);
          });
        } else {
          publisher?.close();
          publisher=ws;
          ws.lease=credential;
          send(listener,'reset');
          send(ws,listener?.status || 'waiting');
          ws.on('message',(data,binary)=>{
            if (publisher!==ws || !local.owns(credential)) return ws.close(1008);
            if (!binary && data.toString()==='reset') return send(listener,'reset');
            if (!binary || data.length!==blockBytes) return ws.close(1008);
            if (listener && ['ready','signal','silent'].includes(listener.status)) send(listener,data);
          });
        }
        ws.on('pong',()=>{ws.alive=true;});
      });
    });
  }
  const pulse=setInterval(()=>{
    for (const ws of [publisher,listener]) {
      if (!ws) continue;
      if (ws.alive===false || (ws===publisher && !local.owns(ws.lease))) ws.terminate();
      else if (ws.readyState===WebSocket.OPEN) {
        ws.alive=false;
        ws.ping();
        // Keep the active player's lease fresh even when Edge throttles background timers.
        if (ws===publisher) send(ws,'tick');
      }
    }
  },2000);
  return {link,attach,close(){
    clearInterval(pulse);
    for(const peer of server.clients) peer.terminate();
    server.close();
  }};
}
