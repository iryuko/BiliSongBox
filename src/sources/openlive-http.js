import { createHash, createHmac, randomUUID } from 'node:crypto';
import { parseJson } from './messages.js';

const API = 'https://live-open.biliapi.com/v2/app/';
const MAX_REPLY = 256 * 1024;
const instructions = new Map([
  [4001, '请核对开发者凭据与项目的接入权限'],
  [4002, '请核对 Access Key 和签名密钥'],
  [4003, '请同步电脑的系统时钟'],
  [4007, '请核对开发者配置的 IP 白名单'],
  [7007, '请在互动应用中心更新主播身份码'],
]);

export class SourceError extends Error {
  constructor(message, { code = null, terminal = false, ended = false } = {}) {
    super(message);
    this.code = code;
    this.terminal = terminal;
    this.ended = ended;
  }
}

export function platformError(code) {
  const hint = instructions.get(code);
  return new SourceError('平台业务码 ' + code + (hint ? '，' + hint : ''), { code, terminal: Boolean(hint) });
}

export function signedHeaders(body, keyId, secret, timestamp = Math.floor(Date.now() / 1000), nonce = randomUUID()) {
  const fields = {
    'x-bili-accesskeyid': keyId,
    'x-bili-content-md5': createHash('md5').update(body, 'utf8').digest('hex'),
    'x-bili-signature-method': 'HMAC-SHA256',
    'x-bili-signature-nonce': nonce,
    'x-bili-signature-version': '1.0',
    'x-bili-timestamp': String(timestamp),
  };
  const canonical = Object.keys(fields).sort().map(key => key + ':' + fields[key]).join('\n');
  return { ...fields, authorization: createHmac('sha256', secret).update(canonical, 'utf8').digest('hex'),
    'content-type': 'application/json', accept: 'application/json' };
}

export function authOrigin(value) {
  if (!value) return '';
  try {
    const url = new URL(value);
    if (value !== url.origin && value !== url.origin + '/') return '';
    if (url.protocol === 'https:' || (url.protocol === 'http:' && url.hostname === '127.0.0.1')) return url.origin;
  } catch {}
  return '';
}
export function postOpenLive(operation, values, credentials, runtime, parentSignal) {
  const body = JSON.stringify(values);
  const headers = signedHeaders(body, credentials.accessKeyId, credentials.accessKeySecret);
  return request(API + operation, body, headers, runtime, parentSignal, false);
}

export function postManaged(operation, values, origin, runtime, parentSignal) {
  return request(origin + '/v1/' + operation, JSON.stringify(values), {'content-type':'application/json'},
    runtime, parentSignal, true);
}

async function request(url, body, headers, runtime, parentSignal, managed) {
  const timeout = AbortSignal.timeout(runtime.httpTimeoutMs);
  const signal = parentSignal ? AbortSignal.any([parentSignal, timeout]) : timeout;
  try {
    const response = await runtime.fetch(url, { method: 'POST', headers, body, signal, redirect: 'error' });
    if (!response.ok && !(managed && response.status === 409)) {
      await response.body?.cancel();
      if (managed) {
        if (response.status === 410) throw platformError(7003);
        if (response.status === 429) throw new SourceError('请求过于频繁，请稍后重新连接', {terminal:true});
        throw new SourceError('授权服务暂不可用，请稍后重试', {terminal:response.status < 500});
      }
      throw new SourceError('平台 HTTP ' + response.status);
    }
    const chunks = [];
    let total = 0;
    for await (const chunk of response.body) {
      total += chunk.length;
      if (total > MAX_REPLY) throw new SourceError('平台接口返回的数据过大');
      chunks.push(chunk);
    }
    const result = parseJson(Buffer.concat(chunks).toString('utf8'));
    if (managed && response.status === 409) {
      const room = /^[1-9]\d{0,18}$/.test(result?.roomId) ? '对应的长房号为 ' + result.roomId : '与当前房间不匹配';
      throw new SourceError('该身份码' + room + '，请核对长房号后重新连接。',{terminal:true});
    }
    if (!Number.isSafeInteger(result?.code)) throw new SourceError('平台回复缺少业务码');
    if (managed && [4001,4002,4003,4007].includes(result.code))
      throw new SourceError('授权服务的项目配置异常，请联系应用维护者',{code:result.code,terminal:true});
    if (result.code !== 0) throw platformError(result.code);
    return result.data;
  } catch (error) {
    if (error instanceof SourceError) throw error;
    if (managed) throw new SourceError('未能连接授权服务，请检查网络后重试');
    throw new SourceError(timeout.aborted ? '平台 HTTP 请求超时' : '未取得有效的平台 HTTP 回复');
  }
}
