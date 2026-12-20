import path from 'node:path';
import { roomNumber } from '../web/room-id.js';
import { authOrigin } from './sources/openlive-http.js';
import { problem } from './core/queue.js';

const projectFields = {
  appId: 'BILI_APP_ID', accessKeyId: 'BILI_ACCESS_KEY_ID',
  accessKeySecret: 'BILI_ACCESS_KEY_SECRET', identityCode: 'BILI_IDENTITY_CODE',
};
export function omitLiveRoomEnvironment(env) {
  for (const key of ['BILI_ROOM_ID', 'BILISONGBOX_AUTH_ORIGIN', ...Object.values(projectFields)]) delete env[key];
}
// A published build can supply a public origin, never a developer key. Keep the
// grant separate from old direct credentials and out of child process env vars.
const grant = Symbol('approved broadcast room');
export function roomGrant(env, roomId) {
  // Retain existing self-managed projects, even if the distribution later adds a service.
  if (env.BILI_APP_ID && env.BILI_ACCESS_KEY_ID && env.BILI_ACCESS_KEY_SECRET) return null;
  const origin = authOrigin(env.BILISONGBOX_AUTH_ORIGIN);
  if (!origin) return null;
  const saved = env[grant];
  return {authOrigin:origin, identityCode:saved?.origin === origin && saved.roomId === roomId ? saved.code : ''};
}
const privateKey = 'localConnectionOverrides';
const supported = new Set([...Object.values(projectFields), 'BILISONGBOX_QQ_API_KEY',
  'BILISONGBOX_NCM_CLI', 'BILISONGBOX_NETEASE_WEB', 'BILISONGBOX_QQ_UIA', 'BILISONGBOX_NETEASE_HANDOFF', 'BILISONGBOX_WINDOWS_MEDIA']);

function clean(value, label, max = 2048) {
  if (typeof value !== 'string' || value.length > max || /[\x00-\x1f\x7f]/u.test(value))
    throw problem(label + '格式无效', 400);
  return value.trim();
}
function flag(value, name) {
  if (typeof value !== 'boolean') throw problem(name + '需要开关值', 400);
  return value;
}
function numericId(value, label) {
  const result = clean(value, label, 32);
  if (result && (!/^[1-9]\d{0,18}$/u.test(result) || BigInt(result) > 9223372036854775807n))
    throw problem('请填写正确的' + label, 400);
  return result;
}

export function inputSettings(old, body, selectProvider) {
  const next = { ...old };
  delete next.sourceMode;
  if (body.roomId !== undefined) {
    const room = clean(body.roomId,'直播间',250);
    next.roomId = room ? roomNumber(room) : '';
    if (next.roomId===null) throw problem('请粘贴 live.bilibili.com 的直播间网址或数字房号',400);
  }
  if (body.logPath !== undefined) {
    next.logPath = clean(body.logPath, '日志路径', 4096);
    if (next.logPath && !path.isAbsolute(next.logPath)) throw problem('请选择或填写日志文件的完整路径', 400);
  }
  if (body.defaultProvider !== undefined) next.defaultProvider = selectProvider(body.defaultProvider).id;
  if (body.logFormat !== undefined && body.logFormat !== 'jsonl' && body.logFormat !== 'auto')
    throw problem('日志格式无法识别', 400);
  return next;
}

export class Connections {
  constructor(engine, env) {
    this.engine = engine;
    this.env = env;
    this.saved = engine.store.setting(privateKey, {});
    env[grant] = this.saved.broadcastGrant;
    for (const [key, value] of Object.entries(this.saved)) if (supported.has(key)) env[key] = value;
  }

  view() {
    const e = this.env;
    const managed = roomGrant(e, this.engine.settings.roomId);
    return {
      platform: process.platform,
      openlive: {authOrigin:managed?.authOrigin || '', appId: e.BILI_APP_ID || '', hasAccessKeyId: !!e.BILI_ACCESS_KEY_ID,
        hasAccessKeySecret: !!e.BILI_ACCESS_KEY_SECRET, hasIdentityCode: !!(managed ? managed.identityCode : e.BILI_IDENTITY_CODE)},
      netease: {useWeb: this.engine.builtin && e.BILISONGBOX_NETEASE_WEB === '1',
        useCatalog: e.BILISONGBOX_NCM_CLI === undefined || !!e.BILISONGBOX_NCM_CLI,
        dispatchConfigured: e.BILISONGBOX_NETEASE_HANDOFF !== undefined,
        dispatchEnabled: e.BILISONGBOX_NETEASE_HANDOFF === '1', canDispatch: ['darwin','win32'].includes(process.platform)},
      qqmusic: {hasApiKey: !!e.BILISONGBOX_QQ_API_KEY, dispatchConfigured:e.BILISONGBOX_QQ_UIA !== undefined, dispatchEnabled: e.BILISONGBOX_QQ_UIA === '1',
        canDispatch: process.platform === 'win32'},
      windowsMedia: e.BILISONGBOX_WINDOWS_MEDIA === '1',
    };
  }

  save(group, body, nextSettings) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw problem('连接配置格式不正确', 400);
    const patch = {};
    let allowed;
    const managed = group === 'openlive' && roomGrant(this.env, nextSettings.roomId);
    if (managed) {
      allowed = ['roomId','authOrigin','identityCode','clearCredentials'];
      if (body.clearCredentials !== undefined && flag(body.clearCredentials, '解除授权')) {
        patch.broadcastGrant = null;
      } else {
        if (body.authOrigin !== managed.authOrigin) throw problem('授权服务已变更，请刷新后重新确认',400);
        const code = clean(body.identityCode ?? '', '主播身份码') || managed.identityCode;
        if (!code || !nextSettings.roomId) throw problem('请填写直播间长房号和主播身份码',400);
        patch.broadcastGrant = {origin:managed.authOrigin, roomId:nextSettings.roomId, code};
      }
    } else if (group === 'openlive') {
      allowed = ['roomId', 'logPath', ...Object.keys(projectFields), 'clearCredentials'];
      if (body.clearCredentials !== undefined && flag(body.clearCredentials, '移除项目凭据'))
        for (const key of Object.values(projectFields)) patch[key] = '';
      for (const [field, key] of Object.entries(projectFields)) {
        if (body[field] === undefined || body[field] === '') continue;
        patch[key] = field === 'appId' ? numericId(body[field], '项目 ID') : clean(body[field], '项目凭据');
      }
    } else {
      if (!['netease','qqmusic'].includes(group)) throw problem('没有这个连接', 404);
      allowed = group === 'qqmusic' ? ['apiKey','clearApiKey'] : ['useCatalog', 'useWeb'];
      if (group === 'netease' && body.useWeb !== undefined) {
        if (!this.engine.builtin) throw problem('网易云网页模式需要点歌台内置播放器',400);
        patch.BILISONGBOX_NETEASE_WEB = flag(body.useWeb,'网易云网页模式') ? '1' : '0';
      }
      allowed.push('dispatchEnabled', 'useAsDefault');
      if (body.useAsDefault !== undefined && flag(body.useAsDefault, '默认平台')) nextSettings.defaultProvider = group;
      if (group === 'qqmusic') {
        if (body.clearApiKey !== undefined && flag(body.clearApiKey,'移除目录密钥')) patch.BILISONGBOX_QQ_API_KEY = '';
        if (body.apiKey !== undefined && body.apiKey !== '') patch.BILISONGBOX_QQ_API_KEY = clean(body.apiKey,'目录密钥');
      } else if (body.useCatalog !== undefined) {
        patch.BILISONGBOX_NCM_CLI = flag(body.useCatalog,'网易云目录') ? this.env.BILISONGBOX_NCM_CLI || 'auto' : '';
      }
      if (body.dispatchEnabled !== undefined) {
        const enabled = flag(body.dispatchEnabled,'客户端点播');
        if (enabled && !this.view()[group].canDispatch) throw problem('本机系统尚不支持这款客户端自动点播', 400);
        patch[group === 'netease' ? 'BILISONGBOX_NETEASE_HANDOFF' : 'BILISONGBOX_QQ_UIA'] = enabled ? '1':'0';
        if (enabled && process.platform === 'win32') patch.BILISONGBOX_WINDOWS_MEDIA = '1';
      }
    }
    if (Object.keys(body).some(key => !allowed.includes(key))) throw problem('包含不支持的连接设置', 400);
    const saved = { ...this.saved, ...patch };
    const changed = Object.entries(patch).some(([key, value]) => key === 'broadcastGrant'
      ? JSON.stringify(this.env[grant]) !== JSON.stringify(value) : this.env[key] !== value);
    this.engine.store.transaction(() => {
      this.engine.store.setSetting(privateKey, saved);
      this.engine.writeSettings(nextSettings);
    });
    this.saved = saved;
    for (const [key,value] of Object.entries(patch)) this.env[key==='broadcastGrant' ? grant : key] = value;
    this.engine.settings = nextSettings;
    this.engine.changed();
    return changed;
  }
}
