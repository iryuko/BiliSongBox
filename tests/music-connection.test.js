import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { access, mkdtemp, mkdir, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createDesktopProviders } from '../src/music/desktop.js';
import * as cli from '../src/music/native/netease-cli.js';
import { startNcmLogin } from '../src/music/desktop-catalog.js';

const first = { songMid: '0039MnYb0qxYhV', songName: '晴天', singerName: '周杰伦' };
const live = { songMid: '00123456789AbC', songName: '晴天 (Live)', singerName: '周杰伦' };
const detail = 'https://i2.y.qq.com/a/song/' + first.songMid;
const qqReply = (songs) => Response.json({ traceId: 'test', ts: 1, songs, hasMore: false });

// Each test closes its providers before the suite removes their SQLite files.
const fixtureRoot = await mkdtemp(path.join(tmpdir(), 'songbox-music-'));
test.after(() => rm(fixtureRoot, {recursive: true, force: true}));

function providers(t, options = {}) {
  const pair = createDesktopProviders({ platform: 'linux', env: {}, ...options });
  t.after(() => pair.forEach((p) => p.close()));
  return pair;
}

test('只读检测区分本地登记、在线授权与远端无结果；保存的 Key 立即用于实际搜歌', async (t) => {
  const env = {};
  let response = () => qqReply([first, live, first]);
  const calls = [];
  const [, p] = providers(t, {
    env,
    fetchImpl: async (url, init) => {
      calls.push([url, init]);
      return response();
    },
  });
  let check = await p.testConnection('晴天');
  assert.equal(check.catalog.source, 'local');
  assert.equal(check.catalog.status, 'not_configured');
  assert.equal(check.catalog.authorized, null);
  await p.addTrack({ url: detail, title: '晴天', artist: '周杰伦' });
  check = await p.testConnection('晴天');
  assert.equal(check.catalog.status, 'local_only');
  assert.equal(check.catalog.localCount, 1);
  assert.equal(check.catalog.searchVerified, false);
  assert.equal(calls.length, 0);

  env.BILISONGBOX_QQ_API_KEY = 'qmk-only-for-this-test';
  check = await p.testConnection('晴天 - 周杰伦');
  assert.equal(check.provider, 'qqmusic');
  assert.equal(check.query, '晴天 - 周杰伦');
  assert.deepEqual(
    [check.catalog.source, check.catalog.status, check.catalog.count, check.catalog.matched,
      check.catalog.authorized, check.catalog.searchVerified],
    ['qq-api', 'ready', 2, 2, true, true],
  );
  assert.equal(check.desktop.playbackConfirmed, null);
  assert.equal(calls[0][0], 'https://a.y.qq.com/discover/search');
  assert.equal(calls[0][1].headers.Authorization, 'Bearer qmk-only-for-this-test');
  assert.equal(JSON.parse(calls[0][1].body).params.keyword, '晴天 周杰伦');
  assert.equal(JSON.stringify(check).includes('qmk-'), false);
  assert.equal((await p.search('晴天 周杰伦')).length, 2);
  assert.equal(p.listTracks().length, 1);
  assert.equal(p.pending(), null);

  response = () => qqReply([]);
  check = await p.testConnection('晴天');
  assert.deepEqual(
    [check.catalog.status, check.catalog.authorized, check.catalog.searchVerified,
      check.catalog.count, check.catalog.localCount],
    ['no_results', true, true, 0, 1],
  );
  assert.deepEqual(await p.search('未收录的曲名'), []);
  response = () => new Response(null, { status: 401 });
  check = await p.testConnection('晴天');
  assert.deepEqual([check.catalog.status, check.catalog.authorized, check.catalog.searchVerified, check.catalog.localCount],
    ['login_required', false, false, 1]);
  assert.equal((await p.search('晴天'))[0].id, first.songMid);
  response = () => Response.json({ ret: 0, sub_ret: 429, msg: '请求频繁' });
  assert.equal((await p.testConnection('晴天')).catalog.status, 'rate_limited');
  response = () => Response.json({ songs: [{ songMid: 'wrong shape', singerName: '某歌手' }] });
  assert.equal((await p.testConnection('晴天')).catalog.status, 'unavailable');
  delete env.BILISONGBOX_QQ_API_KEY;
  assert.equal((await p.probe()).catalogSource, 'local');
});

test('可搜索的公开索引独立于账号授权，连通检测只读取当前平台代理的结果', async (t) => {
  let response;
  const [p] = providers(t, {
    env: { BILISONGBOX_BRAVE_SEARCH_KEY: 'index-fixture' },
    fetchImpl: async () => Response.json(response || { web: { results: [
      { title: 'A - 歌手 - 单曲 - 网易云音乐', url: 'https://music.163.com/song?id=1234' },
      { title: 'A - 歌手 - 单曲 - 网易云音乐', url: 'https://other.example/song?id=1234' },
    ] } }),
  });
  const { catalog } = await p.testConnection('A');
  assert.deepEqual([catalog.source, catalog.status, catalog.searchVerified, catalog.authorized, catalog.matched],
    ['web-index', 'ready', true, null, 1]);
  assert.equal(p.pending(), null);
  response = { type: 'search', query: { original: '没有这首歌' } };
  assert.equal((await p.testConnection('没有这首歌')).catalog.status, 'no_results');
  response = { type: 'error', message: 'fixture' };
  assert.equal((await p.testConnection('没有这首歌')).catalog.status, 'unavailable');
});

test('关闭点播也能检测 Windows 客户端；有窗口或媒体会话不会冒充可派发或已播放', async (t) => {
  const env = {};
  const actions = [];
  let controls = false;
  const [, p] = providers(t, {
    platform: 'win32', env,
    windowsCall: async (action, args) => {
      actions.push(action);
      assert.equal(args.provider, 'qqmusic');
      return { detected: true, dispatch: controls, observation: true };
    },
  });
  const view = () => p.testConnection('晴天').then((result) => result.desktop);
  const disabled = await view();
  assert.deepEqual([disabled.clientDetected, disabled.dispatchEnabled, disabled.nativeDispatch,
    disabled.observationEnabled, disabled.nativeObservation, disabled.playbackConfirmed],
  [true, false, false, false, false, null]);
  env.BILISONGBOX_QQ_UIA = '1';
  env.BILISONGBOX_WINDOWS_MEDIA = '1';
  const window = await view();
  assert.deepEqual([window.clientDetected, window.dispatchEnabled, window.nativeDispatch,
    window.nativeObservation, window.playbackConfirmed], [true, true, false, true, null]);
  controls = true;
  assert.equal((await p.probe()).nativeDispatch, true);
  assert.deepEqual(actions, ['capabilities', 'capabilities', 'capabilities']);
});

test('未授权点播时 Mac 只读应用 bundle；启用后识别网易云的协议，QQ 客户端有自己的检测结果', async (t) => {
  const env = {};
  const calls = [];
  const pair = providers(t, {
    platform: 'darwin', env,
    runFile: async (file, args) => {
      calls.push(file);
      if (file === '/usr/bin/mdfind') return { stdout: '' };
      assert.equal(file, '/usr/bin/plutil');
      const plist = args.at(-1);
      const identifier = plist.includes('QQMusic.app') ? 'com.tencent.QQMusicMac' : 'com.netease.163music';
      if (args.includes('CFBundleIdentifier')) return { stdout: identifier };
      if (args.includes('CFBundleURLTypes')) return { stdout: '[{"CFBundleURLSchemes":["orpheus"]}]' };
      throw new Error('missing key');
    },
  });
  const [wy, qq] = await Promise.all(pair.map((p) => p.probe()));
  assert.deepEqual([wy.clientDetected, wy.nativeDispatch, qq.clientDetected, qq.nativeDispatch],
    [true, false, true, false]);
  env.BILISONGBOX_NETEASE_HANDOFF = '1';
  assert.equal((await pair[0].probe()).nativeDispatch, true);
  assert.ok(calls.includes('/usr/bin/plutil'));
  assert.equal(calls.includes('/usr/bin/open'), false);
});

test('自动查找只采用固定的 npm 包目录和入口，检测时不会运行候选脚本', async (t) => {
  const temp = await mkdtemp(path.join(tmpdir(), 'songbox-auto-cli-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const root = path.join(temp, process.platform === 'win32' ? 'node_modules' : 'lib/node_modules', '@music163', 'ncm-cli');
  const entry = path.join(root, 'dist', 'index.js');
  await mkdir(path.dirname(entry), { recursive: true });
  await writeFile(entry, 'throw new Error("fixture must never execute")');
  const manifest = path.join(root, 'package.json');
  await writeFile(manifest, JSON.stringify({ name: 'other', version: '0.1.7', bin: { 'ncm-cli': 'dist/index.js' } }));
  assert.equal(await cli.verifiedNcmEntry(entry), null);
  await writeFile(manifest, JSON.stringify({ name: '@music163/ncm-cli', version: '0.1.7', bin: { 'ncm-cli': '../other.js' } }));
  assert.equal(await cli.verifiedNcmEntry(entry), null);
  await writeFile(manifest, JSON.stringify({ name: '@music163/ncm-cli', version: '0.1.7', bin: { 'ncm-cli': 'dist/index.js' } }));
  assert.equal(await cli.verifiedNcmEntry(entry), null);
  const bundled = await cli.findNcmCli({BILISONGBOX_NCM_CLI:'auto',NPM_CONFIG_PREFIX:temp});
  assert.ok(bundled?.endsWith(path.join('node_modules','@music163','ncm-cli','dist','index.js')));
  assert.notEqual(bundled, entry);
  assert.equal(await cli.verifiedNcmEntry(bundled), bundled);
});

test('网易云只通过已配置的官方 CLI 发起独立授权，只返回认可的授权网址', async (t) => {
  const temp = await mkdtemp(path.join(tmpdir(), 'songbox-cli-login-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const entry = path.join(temp, 'dist', 'index.js');
  await mkdir(path.dirname(entry), { recursive: true });
  await writeFile(entry, '');
  await writeFile(path.join(temp, 'package.json'), JSON.stringify({ name: '@music163/ncm-cli', version: '0.1.7' }));
  let checked = { success: false, message: '未登录，请执行 ncm-cli login 完成登录' };
  let granted = { success: true, qrCodeUrl: 'https://music.163.com/login?codekey=fixture',
    clickableUrl: 'https://music.163.com/login?codekey=fixture', accessToken: 'NEVER-EXPOSE' };
  const commands = [];
  const env = { BILISONGBOX_NCM_CLI: entry, BILI_ACCESS_KEY_SECRET:'DO-NOT-PASS', BILISONGBOX_QQ_API_KEY:'PRIVATE' };
  const [p] = providers(t, { env, runFile: async (node, args, options) => {
    assert.equal(node, process.execPath);
    assert.equal(args[0], entry);
    assert.equal(options.env?.BILI_ACCESS_KEY_SECRET, undefined);
    assert.equal(options.env?.BILISONGBOX_QQ_API_KEY, undefined);
    assert.equal(options.cwd, path.dirname(entry));
    commands.push(args.slice(1));
    return { stdout: JSON.stringify(args[2] === '--check' ? checked : granted) };
  } });
  const challenge = await p.startLogin();
  assert.equal(challenge.status, 'authorization_required');
  assert.equal(challenge.url, 'https://music.163.com/login?codekey=fixture');
  assert.equal(JSON.stringify(challenge).includes('NEVER-EXPOSE'), false);
  assert.deepEqual(commands, [['login', '--check', '--output', 'json'], ['login', '--background', '--output', 'json']]);

  granted = {success:false,message:'匿名登录失败：签名验证失败'};
  await assert.rejects(p.startLogin(), {code:'LOGIN_REQUIRED',status:422,message:/PrivateKey/u});
  granted = {success:false,message:'匿名登录失败: 登录失败: 非法appId参数 NEVER-EXPOSE'};
  const invalidApp = err => err.code === 'LOGIN_REQUIRED' && err.status === 422 &&
    /应用详情.*AppID/u.test(err.message) && !err.message.includes('NEVER-EXPOSE');
  await assert.rejects(p.startLogin(), invalidApp);
  const signedOut = checked;
  checked = granted;
  commands.length = 0;
  await assert.rejects(p.startLogin(), invalidApp);
  assert.deepEqual(commands,[['login','--check','--output','json']]);
  checked = signedOut;
  for (const url of ['file:///tmp/config', 'https://music.163.com@untrusted.example/authorize',
    'https://music.163.com/login?accessToken=NEVER-EXPOSE',
    'https://music.163.com/redirect?target=https%3A%2F%2Fother.example%2Flogin']) {
    granted = { success: true, qrCodeUrl: url, clickableUrl: url };
    await assert.rejects(p.startLogin(), (err) => err.code === 'PROVIDER_UNAVAILABLE' && !err.message.includes('NEVER-EXPOSE'));
  }
  checked = { success: true, accessToken: 'NEVER-EXPOSE', userName: 'PRIVATE-NAME' };
  commands.length = 0;
  const already = await p.startLogin();
  assert.equal(already.status, 'already_authorized');
  assert.equal(already.url, undefined);
  assert.equal(JSON.stringify(already).includes('PRIVATE'), false);
  assert.deepEqual(commands, [['login', '--check', '--output', 'json']]);
  assert.equal(p.pending(), null);
});

test('网易云扫码短链只解析一次，只有指向官方扫码登录页才显示本地二维码', async () => {
  const short = 'https://163cn.tv/ExaMPle1';
  const target = 'https://music.163.com/st/platform/scanlogin?codekey=example-code&hdw_device=desktop';
  let candidate = short, destination = target, calls = 0;
  const opts = {env:{BILISONGBOX_NCM_CLI:'auto'},
    runFile: async (_exe,args) => ({stdout: JSON.stringify(args[2]==='--check'
      ? {success:false,message:'未登录'} : {success:true,qrCodeUrl:candidate,clickableUrl:candidate})}),
    fetchImpl: async (url,init) => {
      calls++;
      assert.equal(String(url),short);
      assert.equal(init.redirect,'manual');
      assert.equal(init.credentials,'omit');
      return new Response(null,{status:302,headers:{location:destination}});
    }};
  const good = await startNcmLogin(opts,AbortSignal.timeout(5000));
  assert.equal(good.url,target);
  assert.equal(good.status,'authorization_required');
  assert.match(good.qrDataUrl,/^data:image\/png;base64,iVBOR/);
  assert.equal(calls,1);
  for(const bad of ['https://example.org/scanlogin','http://music.163.com/st/platform/scanlogin?codekey=f',
    'https://music.163.com/song?id=1', target+'&access_token=SECRET',target+'&target=https://example.org/']) {
    destination=bad;
    calls=0;
    await assert.rejects(startNcmLogin(opts),{code:'PROVIDER_UNAVAILABLE'});
    assert.equal(calls,1);
  }
  calls=0;
  for(const bad of ['https://163cn.tv.example.org/abc','https://163cn.tv/abc?target=bad','https://163cn.tv/x/y']) {
    candidate=bad;
    await assert.rejects(startNcmLogin(opts),{code:'PROVIDER_UNAVAILABLE'});
  }
  assert.equal(calls,0);
});

test('电脑只在回读到同一次派发、正确歌曲与推进的时间后显示实播已确认', async (t) => {
  let media = { appId: 'QQMusic.exe', state: 'idle' };
  const [, p] = providers(t, { platform:'win32', env:{BILISONGBOX_QQ_UIA:'1', BILISONGBOX_WINDOWS_MEDIA:'1'},
    windowsCall: async (action) => {
      if (action === 'capabilities') return {detected:true, dispatch:true, observation:true};
      if (action === 'read') return media;
      return {accepted:true};
    },
  });
  const track = await p.addTrack({url:detail, title:'晴天', artist:'周杰伦'});
  await p.play(track, {attemptId:'check-progress'});
  const confirmed = () => p.testConnection('晴天').then(view => view.desktop.playbackConfirmed);
  assert.equal(await confirmed(), false);
  media = {appId:'QQMusic.exe', state:'playing', nativeTrackId:track.id, title:'晴天', artist:'周杰伦',
    durationMs:150000, positionMs:1000};
  await p.snapshot();
  assert.equal(await confirmed(), false);
  media = {...media, positionMs:1740};
  await p.snapshot();
  assert.equal(await confirmed(), true);
  media = {...media, nativeTrackId:live.songMid, positionMs:2410};
  await p.snapshot();
  assert.equal(await confirmed(), false);
});

test('网易云表单私钥只交给独立的官方工具配置；新目录验证前保留老授权和正在使用的配置', async (t) => {
  const dataDir = await mkdtemp(path.join(fixtureRoot, 'credentials-'));
  const {privateKey} = generateKeyPairSync('rsa', {modulusLength:2048,
    privateKeyEncoding:{type:'pkcs8',format:'pem'},publicKeyEncoding:{type:'spki',format:'pem'}});
  const profiles = new Map(), authorized = new Set(), commands = [];
  let staged, keyFile;
  const env = {BILISONGBOX_NCM_CLI:'auto'};
  const runFile = async (_node, args, opts) => {
    const homeDir = opts.env.USERPROFILE || opts.env.HOME;
    const command = args.slice(1);
    commands.push(command);
    assert.ok(!command.some(value => value.includes('BEGIN PRIVATE KEY')));
    if (command[0] === 'config') {
      assert.ok(path.resolve(homeDir).startsWith(dataDir + path.sep));
      if (command[2] === 'appId') profiles.set(homeDir,command[3]);
      if (command[2] === 'privateKey') {
        keyFile = command[3];
        assert.ok(keyFile.startsWith(homeDir + path.sep));
        if (process.platform !== 'win32') assert.equal((await stat(keyFile)).mode & 0o777, 0o600);
        assert.match(await readFile(keyFile,'utf8'),/^[\w+/=\s]+$/u);
        staged=homeDir;
      }
      return {stdout:'✓ 已设置 ' + command[2]};
    }
    if (command[0] === 'login') {
      if (command[1] === '--check') return {stdout:JSON.stringify(authorized.has(homeDir)
        ? {success:true} : {success:false,message:'未登录，请执行 ncm-cli login 完成登录'})};
      return {stdout:JSON.stringify({success:true,clickableUrl:'https://music.163.com/login?codekey=fixture'})};
    }
    const id = profiles.get(homeDir) || '777';
    if (profiles.has(homeDir) && !authorized.has(homeDir)) return {stdout:'{"code":401,"message":"未登录"}'};
    return {stdout:JSON.stringify({code:200,data:{records:[{originalId:id,name:'测试曲',artists:[{name:'测试歌手'}]}]}})};
  };
  const [p] = providers(t,{dataDir,env,runFile});
  await assert.rejects(p.configureCredentials({appId:'123',privateKey:'/tmp/some-file'}), {code:'INVALID_INPUT'});
  await assert.rejects(p.configureCredentials({appId:'',privateKey}), {code:'INVALID_INPUT'});
  assert.equal(commands.length,0);
  assert.equal((await p.search('测试曲'))[0].id,'777');
  let save = await p.configureCredentials({appId:'123',privateKey});
  assert.equal(save.configured,true);
  assert.equal(save.appId,'123');
  const firstProfile = staged;
  await assert.rejects(access(keyFile),{code:'ENOENT'});
  assert.ok(!JSON.stringify(save).includes('PRIVATE KEY'));
  const pending = await p.probe();
  assert.deepEqual([pending.profileCredentialsConfigured,pending.credentialAppId,pending.credentialsPending],[true,'123',true]);
  assert.equal((await p.startLogin()).status,'authorization_required');
  assert.equal((await p.testConnection('测试曲')).catalog.status,'login_required');
  assert.equal((await p.search('测试曲'))[0].id,'777');
  authorized.add(firstProfile);
  assert.equal((await p.testConnection('测试曲')).catalog.status,'ready');
  assert.equal((await p.probe()).credentialsPending,false);
  assert.equal((await p.search('测试曲'))[0].id,'123');

  const [reopened] = providers(t,{dataDir,env,runFile});
  assert.deepEqual([(await reopened.probe()).credentialAppId,(await reopened.search('测试曲'))[0].id],['123','123']);
  save = await reopened.configureCredentials({appId:'456',privateKey});
  const secondProfile = staged;
  assert.notEqual(secondProfile, firstProfile);
  assert.equal((await reopened.testConnection('测试曲')).catalog.status,'login_required');
  assert.equal((await reopened.search('测试曲'))[0].id,'123');
  assert.ok(!JSON.stringify(await reopened.probe()).includes(privateKey));
  authorized.add(secondProfile);
  assert.equal((await reopened.testConnection('测试曲')).catalog.status,'ready');
  assert.equal((await reopened.search('测试曲'))[0].id,'456');
  await assert.rejects(access(firstProfile), {code:'ENOENT'});
});

test('随包的网易云 CLI 在真实私有目录写加密配置，使用模拟网关返回官方授权链接', async (t) => {
  const dir = await realpath(await mkdtemp(path.join(fixtureRoot, 'bundled-')));
  const fixture = path.join(dir,'offline.cjs');
  await writeFile(fixture, [
    "require('node:net').Socket.prototype.connect = function () { throw Error('network disabled'); };",
    "const child = require('node:child_process');",
    "child.spawn = () => Object.assign(new (require('node:events').EventEmitter)(), { pid:1234, unref() {} });",
    "require('node:module').syncBuiltinESMExports();",
    "global.fetch = async (input) => {",
    "  const u = new URL(input);",
    "  if (u.hostname === 'openncm.music.163.com' && u.pathname.endsWith('/login/anonymous'))",
    "    return Response.json({code:200,data:{accessToken:'fixture-anonymous',expiresIn:300}});",
    "  if (u.hostname === 'openncm.music.163.com' && u.pathname.endsWith('/qrcodekey/get/v2'))",
    "    return Response.json({code:200,data:{qrCodeUrl:'https://music.163.com/login?codekey=fixture',uniKey:'fixture'}});",
    "  if (u.hostname === 'registry.npmjs.org') return Response.json({version:'0.1.7'});",
    "  throw Error('offline fixture');",
    "};",
  ].join('\n'));
  const modules = fileURLToPath(new URL('../node_modules/',import.meta.url));
  const startup = fileURLToPath(new URL('../src/music/native/ncm-startup.mjs',import.meta.url));
  const runFile = async (node, args, init) => promisify(execFile)(node, [
    '--permission', '--allow-fs-read='+modules, '--allow-fs-read='+dir, '--allow-fs-write='+dir,
    '--allow-fs-read='+startup, '--require', fixture, ...args
  ], init);
  const [p] = providers(t,{dataDir:dir,env:{BILISONGBOX_NCM_CLI:'auto'},runFile});
  const {privateKey} = generateKeyPairSync('rsa', {modulusLength:2048,
    privateKeyEncoding:{type:'pkcs8',format:'pem'},publicKeyEncoding:{type:'spki',format:'pem'}});
  assert.equal((await p.configureCredentials({appId:'1001',privateKey})).configured,true);
  const root = path.join(dir,'netease-accounts');
  const [account] = await readdir(root);
  const profileDir = path.join(root,account);
  const encrypted = JSON.parse(await readFile(path.join(profileDir,'.config','ncm-cli','credentials.enc.json'),'utf8'));
  assert.ok(encrypted.iv && encrypted.data);
  assert.equal(JSON.stringify(encrypted).includes(privateKey),false);
  await assert.rejects(access(path.join(profileDir,'private-key.txt')), {code:'ENOENT'});
  const result = await p.startLogin();
  assert.deepEqual([result.status,result.url],['authorization_required','https://music.163.com/login?codekey=fixture']);
  assert.equal((await p.testConnection('测试曲')).catalog.status,'login_required');
});

test('辅助网络服务无响应时，随包工具能保存密钥并发起授权，模拟扫码后的搜索可用', {timeout:18000}, async t => {
  const dir = await realpath(await mkdtemp(path.join(fixtureRoot, 'slow-')));
  const fixture = path.join(dir,'slow.cjs');
  await writeFile(fixture, [
    "require('node:net').Socket.prototype.connect = function () { throw Error('offline'); };",
    "const child = require('node:child_process');",
    "child.spawn = () => Object.assign(new (require('node:events').EventEmitter)(), {pid:1234,unref(){}});",
    "require('node:module').syncBuiltinESMExports();",
    "global.fetch = async (input, init) => {",
    "  const u = new URL(input);",
    "  if (['api.ipify.org','api.ip.sb','ifconfig.me','registry.npmjs.org'].includes(u.hostname)) {",
    "    await require('node:timers/promises').setTimeout(20000, null, {signal:init?.signal});",
    "    throw Error('auxiliary timeout');",
    "  }",
    "  if (u.hostname !== 'openncm.music.163.com') throw Error('offline');",
    "  if (u.pathname.endsWith('/login/anonymous')) return Response.json({code:200,data:{accessToken:'guest',expiresIn:300}});",
    "  if (u.pathname.endsWith('/qrcodekey/get/v2')) return Response.json({code:200,data:{qrCodeUrl:'https://music.163.com/login?codekey=test',uniKey:'test'}});",
    "  return Response.json({code:200,data:{records:[{name:'听歌',originalId:'101',artists:[{name:'甲'}]}]}});",
    "};",
  ].join('\n'));
  // Song search is loaded from a dynamic manifest after real phone login.
  // Model that command in a child under the same slow-network conditions.
  const search=path.join(dir,'search.mjs');
  await writeFile(search,[
    "if (!process.argv.includes('--keyword=听歌')) process.exit(1);",
    "await fetch('https://api.ipify.org/').catch(()=>{});",
    "const response=await fetch('https://openncm.music.163.com/test-catalog');",
    "console.log(JSON.stringify(await response.json()));",
  ].join('\n'));
  let phoneConfirmed = false;
  const runFile = (node,args,opts) => {
    if (phoneConfirmed && args[1] === 'login' && args[2] === '--check')
      return Promise.resolve({stdout:'{"success":true}'});
    if (phoneConfirmed && args[1] === 'search') args = [search, ...args.slice(1)];
    return promisify(execFile)(node,['--require',fixture,...args],opts);
  };
  const [p] = providers(t,{dataDir:dir,env:{BILISONGBOX_NCM_CLI:'auto'},runFile});
  const privateKey=generateKeyPairSync('rsa',{modulusLength:2048}).privateKey.export({type:'pkcs8',format:'pem'}).toString();
  const saved=await p.configureCredentials({appId:'101',privateKey},{signal:AbortSignal.timeout(5000)});
  assert.ok(saved.configured);
  assert.equal((await p.startLogin({signal:AbortSignal.timeout(6500)})).status,'authorization_required');
  phoneConfirmed = true;
  const verified=await p.testConnection('听歌',{signal:AbortSignal.timeout(5000)});
  assert.equal(verified.catalog.matched,1,verified.catalog.detail);
  assert.equal((await p.search('听歌',{signal:AbortSignal.timeout(5000)}))[0].id,'101');
});

test('网易云官方工具超时或缺少查歌命令时，提示具体故障并保护凭据', async t => {
  let failure = {killed:true,stderr:'SECRET'};
  const [p] = providers(t,{env:{BILISONGBOX_NCM_CLI:'auto'},
    runFile:async()=>{throw Object.assign(new Error('SECRET'),failure);}});
  await assert.rejects(p.search('听歌'),err => /查歌.*超时/.test(err.message) && !err.message.includes('SECRET'));
  failure={stderr:"error: unknown command 'search' SECRET"};
  await assert.rejects(p.search('听歌'),err => /查歌命令/.test(err.message) && !err.message.includes('SECRET'));
});

test('首次填写私有配置时，待授权的查询只访问该工作区，保存失败也不替换此前的一对凭据', async (t) => {
  const dataDir = await mkdtemp(path.join(fixtureRoot, 'first-'));
  const env = {};
  let failSecondWrite = false;
  const profiles = [];
  const runFile = async (_node,args,init) => {
    const profile = init.env.USERPROFILE || init.env.HOME;
    assert.ok(profile?.startsWith(dataDir + path.sep), 'must use the application-owned profile');
    profiles.push(profile);
    if (args[1] === 'config') {
      if (failSecondWrite && args[3] === 'privateKey') throw new Error('could not write');
      return {stdout:'✓ 已设置 ' + args[3]};
    }
    if (args[1] === 'login') return {stdout:'{"success":false,"message":"未登录"}'};
    throw new Error('unexpected catalog request');
  };
  const [p] = providers(t,{dataDir,env,runFile});
  await assert.rejects(p.startLogin(), {code:'LOGIN_REQUIRED'});
  assert.equal(profiles.length,0);
  const {privateKey} = generateKeyPairSync('rsa', {modulusLength:2048,
    privateKeyEncoding:{type:'pkcs8',format:'pem'},publicKeyEncoding:{type:'spki',format:'pem'}});
  await p.configureCredentials({appId:'1001',privateKey});
  const previous = profiles[0];
  env.BILISONGBOX_NCM_CLI='auto';
  await assert.rejects(p.search('测试曲'),{code:'LOGIN_REQUIRED'});
  assert.ok(profiles.every(profile => profile === previous));
  failSecondWrite = true;
  await assert.rejects(p.configureCredentials({appId:'1002',privateKey}),{code:'PROVIDER_UNAVAILABLE'});
  assert.equal((await p.probe()).credentialAppId,'1001');
  assert.equal((await readdir(path.join(dataDir,'netease-accounts'))).length,1);
});
