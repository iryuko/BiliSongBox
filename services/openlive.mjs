// Operator-only service. The desktop distribution contains no server credentials.
// Put TLS and per-client request limits in front of this loopback listener.
import {createServer} from 'node:http';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {positiveInt64} from '../src/sources/messages.js';
import {approvedSocket} from '../src/sources/openlive-protocol.js';
import {postOpenLive,SourceError} from '../src/sources/openlive-http.js';

function secret(value) {
  if (typeof value!=='string' || !value.trim() || /[\r\n]/.test(value)) throw Error('缺少有效的开发者凭据');
  return value.trim();
}

async function read(req) {
  let size=0;
  const parts=[];
  for await (const chunk of req) {
    if ((size+=chunk.length)>8192) throw Error('size');
    parts.push(chunk);
  }
  const value=JSON.parse(Buffer.concat(parts).toString());
  if (!value || typeof value!=='object' || Array.isArray(value)) throw Error('body');
  return value;
}

export function createAuthService(env,{fetch=globalThis.fetch,leaseMs=55000}={}) {
  const app_id=JSON.rawJSON(positiveInt64(env.BILI_APP_ID,'项目 ID'));
  const keys={accessKeyId:secret(env.BILI_ACCESS_KEY_ID),accessKeySecret:secret(env.BILI_ACCESS_KEY_SECRET)};
  const post=(op,body)=>postOpenLive(op,body,keys,{fetch,httpTimeoutMs:6000});
  const sessions=new Map();
  let closing, starting=0, starts=0, resetAt=0;
  function release(ticket) {
    const session=sessions.get(ticket);
    if (!session) return;
    sessions.delete(ticket);
    clearTimeout(session.timer);
    return post('end',{app_id,game_id:session.game});
  }
  function arm(ticket,session) {
    clearTimeout(session.timer);
    session.timer=setTimeout(()=>release(ticket)?.catch(()=>{}),leaseMs);
    session.timer.unref();
  }

  async function handle(req,res) {
    const send=(status,body={})=>{
      res.writeHead(status,{'content-type':'application/json','cache-control':'no-store'});
      res.end(JSON.stringify(body));
    };
    if (closing) return send(503);
    if (req.headers.origin || req.headers['sec-fetch-site']) return send(403);
    if (req.method!=='POST' || !['/v1/start','/v1/heartbeat','/v1/end'].includes(req.url)) return send(404);
    if (req.headers['content-type']?.split(';')[0]!=='application/json') return send(415);
    if (Number(req.headers['content-length'])>8192) return send(413);
    const body=await read(req).catch(()=>null);
    if (!body) return send(400);
    if (req.url==='/v1/start') {
      const {identityCode:code,roomId}=body;
      if (Object.keys(body).length!==2 || typeof roomId!=='string' || !/^[1-9]\d{0,18}$/.test(roomId) ||
          BigInt(roomId)>9223372036854775807n || typeof code!=='string' || !code.trim() || code.length>2048 ||
          /[\x00-\x1f\x7f]/.test(code)) return send(400);
      if (Date.now()>=resetAt) {starts=0; resetAt=Date.now()+60000;}
      if (++starts>120 || starting>=12 || sessions.size+starting>=500) return send(429);
      starting++;
      try {
        const result=await post('start',{code,app_id});
        const game=result?.game_info?.game_id;
        if (typeof game!=='string' || !game || game.length>2048) return send(502);
        const anchor=result.anchor_info;
        const official=String(anchor?.room_id);
        const auth=result.websocket_info?.auth_body;
        const links=result.websocket_info?.wss_link;
        const wss=Array.isArray(links)?links.filter(approvedSocket):[];
        if (closing || res.destroyed || official!==roomId || typeof auth!=='string' || !auth || !wss.length) {
          await post('end',{app_id,game_id:game}).catch(()=>{});
          if (official!==roomId && /^[1-9]\d{0,18}$/.test(official)) return send(409,{roomId:official});
          return send(502);
        }
        const ticket=randomBytes(32).toString('base64url');
        const session={game,busy:false};
        sessions.set(ticket,session);
        arm(ticket,session);
        res.on('close',()=>{ if (!res.writableFinished) release(ticket)?.catch(()=>{}); });
        // game_id is needed to match the WS INTERACTION_END notification.
        // Only an opaque lease can authorize follow-up HTTP calls.
        return send(200,{code:0,data:{ticket,game_info:{game_id:game},
          anchor_info:{room_id:roomId,open_id:anchor.open_id},
          websocket_info:{auth_body:auth,wss_link:wss}}});
      } finally {starting--;}
    }
    const {ticket}=body;
    if (Object.keys(body).length!==1 || typeof ticket!=='string' || !/^[\w-]{43}$/.test(ticket)) return send(400);
    const session=sessions.get(ticket);
    if (!session) return send(410);
    if (req.url==='/v1/end') {
      await release(ticket);
    } else {
      if (session.busy || Date.now()<session.nextAt) return send(429);
      session.busy=true;
      session.nextAt=Date.now()+5000;
      try {
        await post('heartbeat',{game_id:session.game});
        if (sessions.has(ticket)) arm(ticket,session);
      } catch (error) {
        if (error.code===7003) {clearTimeout(session.timer);sessions.delete(ticket);}
        throw error;
      } finally {session.busy=false;}
    }
    send(200,{code:0,data:{}});
  }

  const server=createServer({requestTimeout:10000,headersTimeout:8000,maxHeaderSize:8192},(req,res)=>{
    handle(req,res).catch(error=>{
      if (res.destroyed || res.headersSent) return;
      const code=error instanceof SourceError && Number.isSafeInteger(error.code) ? error.code : null;
      res.writeHead(code===null?502:200,{'content-type':'application/json','cache-control':'no-store'});
      res.end(JSON.stringify({code}));
    });
  });
  server.maxConnections=600;
  return {
    async listen(port) {
      server.listen(port,'127.0.0.1');
      await once(server,'listening');
      return server.address().port;
    },
    close() {
      return closing ??= (async()=>{
        const drained=new Promise(resolve=>server.close(resolve));
        await Promise.allSettled([...sessions.keys()].map(release));
        await drained;
      })();
    },
  };
}

if (import.meta.main) {
  const service=createAuthService(process.env);
  const port=await service.listen(Number(process.env.PORT || 17331));
  console.log('BiliSongBox 授权服务已启动，监听 127.0.0.1 端口 '+port);
  for (const signal of ['SIGINT','SIGTERM']) process.once(signal,()=>void service.close());
}
