import {randomUUID} from 'node:crypto';
import {WebSocket, WebSocketServer} from 'ws';
import {musicError} from './desktop-catalog.js';

// A separate, console-session-only channel. The overlay, room extension and
// /state never receive playback URLs. Each reply belongs to a single lookup.
export class NeteaseBrowser {
  server = new WebSocketServer({noServer:true,maxPayload:8192});
  pending = new Map();

  get peer() {
    return [...this.server.clients].filter(ws=>ws.readyState===WebSocket.OPEN).at(-1);
  }

  attach(req,socket,head,changed) {
    this.server.handleUpgrade(req,socket,head,ws=>{
      ws.on('error',()=>ws.terminate());
      ws.on('close',()=>{
        for (const job of this.pending.values()) if (job.ws===ws) job.finish();
        changed();
      });
      ws.on('message',(raw,binary)=>{
        if (binary) return;
        let msg;
        try { msg=JSON.parse(raw); } catch { return; }
        const job=this.pending.get(msg?.requestId);
        if (job?.ws===ws) job.finish(msg.entry);
      });
      changed();
    });
  }

  lookup(id,signal) {
    const ws=this.peer;
    const requestId=randomUUID();
    const timeout=AbortSignal.any([signal,AbortSignal.timeout(5000)]);
    timeout.throwIfAborted();
    return new Promise((resolve,reject)=>{
      const abort=()=>finish();
      const finish=entry=>{
        this.pending.delete(requestId);
        timeout.removeEventListener('abort',abort);
        if (entry && typeof entry==='object') resolve(entry);
        else reject(musicError('UNPLAYABLE','浏览器未能取得网易云音频。请检查扩展权限和网页登录状态',422));
      };
      this.pending.set(requestId,{ws,finish});
      timeout.addEventListener('abort',abort,{once:true});
      ws.send(JSON.stringify({id:String(id),requestId}));
    });
  }

  disconnect() {
    for (const ws of this.server.clients) ws.terminate();
  }

  close() {
    this.disconnect();
    this.server.close();
  }
}
