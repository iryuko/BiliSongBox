import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createDesktopProviders } from '../src/music/desktop.js';

const wy = {
  url: 'https://music.163.com/#/song?id=1403356922&userid=1234',
  title: 'No Fear No More', artist: 'Madeon', album: 'Good Faith', durationMs: 195000
};
const qq = {
  url: 'https://y.qq.com/n/ryqq/songDetail/0039MnYb0qxYhV?ADTAG=share',
  title: '测试曲', artist: '甲', album: '专辑'
};

// Windows holds SQLite files open until each test's provider cleanup has run.
const fixtureRoot = await mkdtemp(path.join(tmpdir(), 'songbox-client-'));
test.after(() => rm(fixtureRoot, {recursive: true, force: true}));
function temporary() {
  return mkdtemp(path.join(fixtureRoot, 'case-'));
}

function providers(t, options = {}) {
  const pair = createDesktopProviders({env: {}, ...options});
  t.after(() => pair.forEach(p => p.close?.()));
  return pair;
}

test('平台曲库独立，后台搜歌保存官方 ID，剥离分享参数，重启仍可搜到', async t => {
  const dataDir = await temporary();
  const [netease, qmusic] = providers(t, {dataDir});
  const found = await netease.addTrack(wy);
  assert.equal(found.id, '1403356922');
  assert.equal(found.url, 'https://music.163.com/song?id=1403356922');
  await qmusic.addTrack(qq);
  assert.equal((await netease.search('No Fear No More Madeon'))[0].album, 'Good Faith');
  assert.equal((await qmusic.search('测试曲 甲'))[0].id, '0039MnYb0qxYhV');
  assert.equal(netease.pending(), null);
  assert.equal((await netease.snapshot()).state, 'idle');
  await assert.rejects(qmusic.search('No Fear No More'), err =>
    err.code === 'CATALOG_MISS' && new URL(err.searchUrl).hostname === 'y.qq.com');
  const [reopened] = providers(t, {dataDir});
  assert.equal(reopened.listTracks()[0].id, '1403356922');
  assert.equal((await reopened.search('No Fear No More'))[0].artist, 'Madeon');
  for (const url of [qq.url, 'https://music.163.com@other.example/song?id=1',
    'https://music.163.com/media/song/1.mp3', 'https://music.163.com/song?id=1%26cmd%3Dnext']) {
    await assert.rejects(netease.addTrack({...wy, url}), {status: 400});
  }
});

test('打开详情与主播确认分开，陈旧尝试、错误曲目和未确认的切歌都被拒绝', async t => {
  const dataDir = await temporary();
  const [, p] = providers(t, {dataDir});
  const track = await p.addTrack(qq);
  await p.play(track, {attemptId:'first'});
  assert.deepEqual([p.pending().attemptId, p.pending().trackId, p.pending().artist, p.pending().manual],
    ['first', track.id, '甲', true]);
  assert.equal((await p.snapshot()).state, 'awaiting_operator');
  assert.equal((await p.snapshot()).positionMs, undefined);
  assert.throws(() => p.report({attemptId:'first',trackId:'another',state:'playing'}), {status:409});
  await assert.rejects(p.stop({attemptId:'first'}), {status:409});
  p.report({attemptId:'first',trackId:track.id,state:'playing'});
  assert.equal((await p.snapshot()).confirmation, 'operator');
  const [, reopened] = providers(t, {dataDir});
  assert.equal(reopened.pending().attemptId, 'first');
  assert.equal((await reopened.snapshot()).state, 'awaiting_operator');
  reopened.report({attemptId:'first',trackId:track.id,state:'ended'});
  assert.equal((await reopened.snapshot()).state, 'ended');
  await reopened.play(track, {attemptId:'second'});
  assert.throws(() => reopened.report({attemptId:'first',trackId:track.id,state:'ended'}), {status:409});
  reopened.report({attemptId:'second',trackId:track.id,state:'paused'});
  await reopened.stop({attemptId:'second'});
  assert.equal((await reopened.snapshot()).state, 'paused');
});

test('macOS 在队首向指定 bundle 发送网页同款网易云指令，重试和重启均不重复唤起', async t => {
  const dataDir = await temporary();
  const commands = [];
  const options = {dataDir, platform:'darwin', env:{BILISONGBOX_NETEASE_HANDOFF:'1'},
    runFile: async (file, args) => { commands.push({file,args}); return {stdout:''}; }};
  const [p] = providers(t, options);
  const track = await p.addTrack(wy);
  await p.search('No Fear No More');
  assert.deepEqual(commands, []);
  await p.play(track, {attemptId:'one'});
  await p.play(track, {attemptId:'one'});
  assert.equal(commands.length, 1);
  assert.equal(commands[0].file, '/usr/bin/open');
  const [flag, bundle, url] = commands[0].args;
  assert.deepEqual([flag,bundle], ['-b','com.netease.163music']);
  assert.ok(url.startsWith('orpheus://'));
  assert.deepEqual(JSON.parse(Buffer.from(url.slice(10),'base64')), {
    type:'song', id:1403356922, cmd:'play', channel:'webset'
  });
  const [reopened] = providers(t, options);
  await reopened.play(track, {attemptId:'one'});
  assert.equal(commands.length, 1);
  assert.equal((await reopened.snapshot()).state, 'awaiting_operator');
});

test('官方 CLI 只跑 search，使用公开 originalId，向下游保留不可播标记', async t => {
  const dir = await temporary();
  await mkdir(path.join(dir,'dist'));
  await writeFile(path.join(dir,'package.json'), JSON.stringify({name:'@music163/ncm-cli', version:'0.1.7'}));
  const entry = path.join(dir,'dist','index.js');
  const query = 'No Fear "No More" & Madeon';
  const args = ['search','song','--keyword='+query,'--userInput=搜索 '+query,'--output','json'];
  const payload = {code:200, data:{records:[
    {id:'not-a-public-id',originalId:'1403356922',name:'No Fear No More',artists:[{name:'Madeon'}],album:{name:'Good Faith'},duration:195000,visible:true},
    {id:'private',originalId:'12345',name:'No Fear No More',artists:[{name:'甲'}],album:{name:'专辑'},visible:false},
    {id:'letters',name:'错误结果',artists:[{name:'乙'}]}
  ]}};
  await writeFile(entry, 'if (JSON.stringify(process.argv.slice(2)) !== '+JSON.stringify(JSON.stringify(args))+') process.exit(3);\nconsole.log('+JSON.stringify(JSON.stringify(payload))+');');
  const [p] = providers(t, {env:{BILISONGBOX_NCM_CLI:entry}});
  const hits = await p.search(query);
  assert.deepEqual(hits.map(h=>h.id), ['1403356922','12345']);
  assert.equal(hits[0].durationMs, 195000);
  assert.equal(hits[0].artist, 'Madeon');
  await assert.rejects(p.play(hits[1], {attemptId:'no'}), {code:'UNPLAYABLE'});
  assert.equal(p.pending(), null);
  await writeFile(entry,'console.log(JSON.stringify({code:401, message:"请先登录"}))');
  await assert.rejects(p.search('独立查询'), {code:'LOGIN_REQUIRED'});
});

test('公开索引只接受指定平台的官方单曲地址，限流保留队列', async t => {
  const calls = [];
  const [,p] = providers(t, {env:{BILISONGBOX_BRAVE_SEARCH_KEY:'fixture-key'}, fetchImpl:async (url, init) => {
    calls.push([new URL(url),init]);
    if (new URL(url).searchParams.get('q').includes('限流')) return new Response('', {status:429});
    return Response.json({web:{type:'search',results:[
      {url:qq.url,title:'测试曲 - 甲 - QQ音乐-千万正版音乐海量无损曲库'},
      {url:'https://other.example/song',title:'测试曲 - 乙 - QQ音乐'},
      {url:'https://y.qq.com/n/ryqq/singer/0039MnYb0qxYhV',title:'测试曲 - 丙 - QQ音乐'}
    ]}});
  }});
  const hits = await p.search('测试曲 甲');
  assert.equal(calls[0][0].origin, 'https://api.search.brave.com');
  assert.ok(calls[0][0].searchParams.get('q').includes('site:y.qq.com'));
  assert.equal(calls[0][1].headers['X-Subscription-Token'], 'fixture-key');
  assert.deepEqual(hits.map(x=>[x.id,x.title,x.artist]), [['0039MnYb0qxYhV','测试曲','甲']]);
  await assert.rejects(p.search('限流'), {code:'RATE_LIMIT'});
});

test('QQ 官方网关按文档请求单曲，保留 MID，识别 HTTP 200 中的网关与业务错误', async t => {
  let response = {traceId:'fixture',ts:1,songs:[{songMid:'0039MnYb0qxYhV',songName:'晴天',singerName:'周杰伦',
    songH5Url:'https://i2.y.qq.com/a/song/0039MnYb0qxYhV'}, null, {songMid:'invalid',songName:'曲',singerName:'乙'}],
    hasMore:false, albums:null, playlists:null, mvs:null, radios:null, singers:null};
  const calls=[];
  const [,p] = providers(t,{env:{BILISONGBOX_QQ_API_KEY:'qmk-fixture'}, fetchImpl:async (url, options) => {
    calls.push({url:String(url),options}); return Response.json(response);
  }});
  const tracks = await p.search('晴天 周杰伦');
  assert.deepEqual(tracks.map(t=>[t.id,t.title,t.artist,t.album]), [['0039MnYb0qxYhV','晴天','周杰伦',undefined]]);
  assert.ok(!JSON.stringify(tracks).includes('qmk-'));
  assert.equal(calls[0].url,'https://a.y.qq.com/discover/search');
  assert.equal(calls[0].options.redirect, 'error');
  assert.equal(calls[0].options.headers.Authorization, 'Bearer qmk-fixture');
  assert.deepEqual(JSON.parse(calls[0].options.body), {params:{keyword:'晴天 周杰伦',type:'0',page:0},comm:{skill_version:'0.0.3'}});
  const registered = await p.addTrack({...qq, url:'https://i2.y.qq.com/a/song/0039MnYb0qxYhV'});
  assert.equal(registered.id, '0039MnYb0qxYhV');
  response={ret:0,sub_ret:429,msg:'请求频繁'};
  await assert.rejects(p.search('第三首'), {code:'RATE_LIMIT'});
  response={ret:401,msg:'unauthorized'};
  await assert.rejects(p.search('第三首'), {code:'LOGIN_REQUIRED'});
  response={ret:-1,msg:'other error'};
  await assert.rejects(p.search('第三首'), {code:'PROVIDER_UNAVAILABLE'});
});

test('探测读取注册或媒体会话，开关已启用而目标机未就绪时显示可人工处理', async t => {
  let found = {dispatch:false, observation:false};
  const calls = [];
  const [p] = providers(t, {platform:'win32',env:{BILISONGBOX_NETEASE_HANDOFF:'1',BILISONGBOX_WINDOWS_MEDIA:'1'},
    windowsCall:async (action,args) => {calls.push([action,args]); return found;}});
  const absent = await p.probe();
  assert.deepEqual([absent.available,absent.nativeDispatch,absent.nativeObservation], [true,false,false]);
  assert.equal(calls[0][0],'capabilities');
  assert.equal(calls[0][1].appId, 'cloudmusic.exe');
  found = {dispatch:true,observation:true};
  const present = await p.probe();
  assert.deepEqual([present.nativeDispatch,present.nativeObservation],[true,true]);
});

test('Windows 辅助程序不可用时仍按系统登记的网易云程序点播一次，不冒充实播',async t=>{
  const exe='C:\\Program Files\\NetEase\\CloudMusic\\cloudmusic.exe';
  let handler='"'+exe+'" --webcmd="%1"';
  const launched=[], probes=[];
  const [p]=providers(t,{platform:'win32',env:{BILISONGBOX_NETEASE_HANDOFF:'1',BILISONGBOX_WINDOWS_MEDIA:'1'},
    windowsCall:async(action)=>{probes.push(action);throw new Error('no worker');},
    runFile:async(file,args,options)=>{
      assert.equal(file,'C:\\Windows\\System32\\reg.exe');
      assert.deepEqual(args,['query','HKCR\\orpheus\\shell\\open\\command','/ve']);
      assert.equal(options.shell,false);
      return {stdout:'\r\nHKEY_CLASSES_ROOT\\orpheus\\shell\\open\\command\r\n    (默认)    REG_SZ    '+handler+'\r\n'};
    },
    statFile:async file=>({isFile:()=>file===exe}),
    spawnClient:(file,args,opts)=>{
      launched.push({file,args,opts});
      const child=new EventEmitter();
      child.unref=()=>{};
      queueMicrotask(()=>child.emit('spawn'));
      return child;
    }});
  const status=await p.probe();
  assert.equal(status.nativeDispatch,true);
  assert.equal(status.nativeObservation,false);
  assert.equal(launched.length,0);
  const track=await p.addTrack(wy);
  await p.play(track,{attemptId:'fallback'});
  await p.play(track,{attemptId:'fallback'});
  assert.equal(launched.length,1);
  assert.deepEqual(probes,['capabilities']);
  const [{file,args,opts}]=launched;
  assert.equal(file,exe);
  assert.equal(opts.shell,false);
  assert.equal(args.length,1);
  assert.ok(args[0].startsWith('--webcmd=orpheus://'));
  assert.deepEqual(JSON.parse(Buffer.from(args[0].split('://')[1],'base64')),
    {type:'song',id:1403356922,cmd:'play',channel:'webset'});
  assert.equal((await p.snapshot()).state,'awaiting_operator');
  for (handler of ['"'+exe+'" --extra "%1"', '"'+exe+'" "%1" & other', '"D:\\other.exe" "%1"', '"'+exe+'" --webcmd="%1']) {
    assert.equal((await p.probe()).nativeDispatch,false);
  }
});

test('Windows 网易云派发失败时保留手动播放提示，空媒体会话不能覆盖失败原因',async t=>{
  const [p]=providers(t,{platform:'win32',env:{BILISONGBOX_NETEASE_HANDOFF:'1',BILISONGBOX_WINDOWS_MEDIA:'1'},
    windowsCall:async (action)=>action==='neteasePlay'?{accepted:false}:null});
  const track=await p.addTrack(wy);
  await p.play(track,{attemptId:'not-opened'});
  await p.snapshot();
  assert.equal(p.pending().state,'awaiting_operator');
  assert.match(p.pending().detail,/未确认此次派发|未能.*播放/);
  assert.equal(p.pending().manual,true);
});

test('Windows 网易云按 ID 派发，独立应用、版本、实际进度和结束都要吻合', async t => {
  let media = {appId:'cloudmusic.exe', state:'idle', title:'', artist:'', album:''};
  let dispatched;
  const [p] = providers(t, {platform:'win32',
    env:{BILISONGBOX_NETEASE_HANDOFF:'1',BILISONGBOX_WINDOWS_MEDIA:'1'},
    windowsCall:async (action, args) => {
      if (action === 'neteasePlay') { dispatched = args; return {accepted:true}; }
      if (action === 'read') return media;
      throw Error('unexpected action');
    }});
  const track = await p.addTrack(wy);
  await p.play(track, {attemptId:'windows'});
  assert.equal(dispatched.id, '1403356922');
  const playing = {appId:'cloudmusic.exe', state:'playing', title:'No Fear No More', artist:'Madeon',
    album:'Good Faith', durationMs:195000,positionMs:1000};
  media = {...playing,appId:'spotify.exe'};
  assert.equal((await p.snapshot()).state, 'awaiting_operator');
  assert.match(p.pending().detail,/已发出播放请求.*尚未确认/);
  media = {...playing,album:'Live'};
  assert.equal((await p.snapshot()).state, 'awaiting_operator');
  media = playing;
  assert.equal((await p.snapshot()).state, 'awaiting_operator');
  assert.equal((await p.snapshot()).state, 'awaiting_operator');
  media = {...playing, positionMs:1800};
  const confirmed = await p.snapshot();
  assert.deepEqual([confirmed.state,confirmed.trackId,confirmed.confirmation,confirmed.positionMs],
    ['playing',track.id,'matched_metadata',1800]);
  assert.equal(p.pending().manual, false);
  media = {...playing,album:'Manual change'};
  assert.equal((await p.snapshot()).state,'awaiting_operator');
  assert.equal(p.pending().manual, true);
  media = {...playing,state:'paused',positionMs:27000};
  assert.equal((await p.snapshot()).state, 'paused');
  media = {...playing,state:'playing',positionMs:194600};
  await p.snapshot();
  media = {...playing,state:'idle',positionMs:195000};
  assert.equal((await p.snapshot()).state, 'ended');
});

test('QQ Windows 只请求语义定位的客户端播放，已在播的同名曲不能给新请求作证', async t => {
  let media = {appId:'QQMusic.exe',state:'playing',title:'测试曲',artist:'甲',album:'专辑',durationMs:240000,positionMs:31000};
  const commands = [];
  const [,p] = providers(t, {platform:'win32',
    env:{BILISONGBOX_QQ_UIA:'1',BILISONGBOX_WINDOWS_MEDIA:'1'},
    windowsCall:async (action, args) => {
      if (action === 'read') return media;
      commands.push({action,args});
      return {accepted:true};
    }});
  const track = await p.addTrack(qq);
  await p.search('测试曲 甲');
  assert.deepEqual(commands, []);
  await p.play(track,{attemptId:'qq1'});
  assert.equal(commands[0].action,'qqPlay');
  assert.deepEqual([commands[0].args.title,commands[0].args.artist,commands[0].args.album], ['测试曲','甲','专辑']);
  media = {...media, positionMs:32000};
  await p.snapshot();
  media = {...media, positionMs:33000};
  assert.equal((await p.snapshot()).state, 'awaiting_operator');
  media = {...media, positionMs:200};
  await p.snapshot();
  media = {...media, positionMs:1200};
  assert.equal((await p.snapshot()).confirmation, 'matched_metadata');
  // Native pause only counts when the named source really reports a silent state.
  await assert.rejects(p.stop({attemptId:'qq1'}), {status:409});
  assert.equal(commands.at(-1).action,'pause');
  media = {...media,appId:'Other.exe',state:'paused'};
  await assert.rejects(p.stop({attemptId:'qq1'}), {status:409});
});

test('同一专辑同名的两条平台记录无法凭 Windows 媒体信息分辨，保留给主播确认', async t => {
  let pos=0;
  const [,p] = providers(t, {platform:'win32', env:{BILISONGBOX_WINDOWS_MEDIA:'1'},
    windowsCall:async () => ({appId:'QQMusic.exe', state:'playing',title:'测试曲',artist:'甲',album:'专辑',
      durationMs:120000,positionMs:pos+=800})});
  const track = await p.addTrack(qq);
  await p.addTrack({...qq,url:'https://y.qq.com/n/ryqq/songDetail/00123456789AbC'});
  await p.play(track,{attemptId:'manual'});
  await p.snapshot();
  const result = await p.snapshot();
  assert.equal(result.state, 'awaiting_operator');
  assert.notEqual(result.confirmation,'matched_metadata');
});

test('QQ 缺少专辑时，只有当前播放控件实际回读到目标 MID 和推进的媒体时间才自动确认', async t => {
  let media = {appId:'QQMusic.exe', state:'idle'};
  const [,p] = providers(t,{platform:'win32',env:{BILISONGBOX_QQ_UIA:'1',BILISONGBOX_WINDOWS_MEDIA:'1'},
    windowsCall:async (action,args) => {
      if (action === 'read') {
        assert.equal(args.includeQqId,true);
        return media;
      }
      return {accepted:true};
    }});
  const track = await p.addTrack({...qq,album:''});
  await p.play(track,{attemptId:'native-id'});
  const playing={appId:'QQMusic.exe',state:'playing',title:'测试曲',artist:'甲',album:'',durationMs:122000};
  media = {...playing,nativeTrackId:'00123456789AbC',positionMs:1000};
  assert.equal((await p.snapshot()).state,'awaiting_operator');
  media = {...playing,nativeTrackId:track.id,positionMs:1300};
  await p.snapshot();
  media = {...media,positionMs:2000};
  const good = await p.snapshot();
  assert.deepEqual([good.state,good.nativeTrackId,good.confirmation,p.pending().manual],
    ['playing',track.id,'client_track_id',false]);
  media = {...media,positionMs:121700};
  await p.snapshot();
  media = {...media,state:'paused',positionMs:122000};
  const end = await p.snapshot();
  assert.equal(end.state,'awaiting_operator');
  assert.match(end.detail,/全曲时长/u);
  assert.equal(p.pending().manual,true);
  media = {...playing,nativeTrackId:'00123456789AbC',positionMs:2300};
  const lost = await p.snapshot();
  assert.equal(lost.state,'awaiting_operator');
  assert.ok(!lost.nativeTrackId);
});

test('开启 Windows 回读时，未被点歌机派发的客户端音频仍按媒体会话状态报告', async t => {
  const [p] = providers(t,{platform:'win32',env:{BILISONGBOX_WINDOWS_MEDIA:'1'},
    windowsCall:async () => ({appId:'cloudmusic.exe',state:'playing',title:'其他音乐',positionMs:4000,durationMs:100000})});
  const snapshot=await p.snapshot();
  assert.deepEqual([snapshot.state,snapshot.trackId,snapshot.positionMs,snapshot.attemptId], ['playing',null,4000,undefined]);
  assert.equal(p.pending(),null);
});

test('两条连接争用同次派发时只打开一次', async t => {
  const dataDir = await temporary();
  let sends=0;
  const opts = {dataDir,platform:'darwin',env:{BILISONGBOX_NETEASE_HANDOFF:'1'},runFile:async () => {sends++;return {stdout:''};}};
  const [one] = providers(t,opts);
  const [two] = providers(t,opts);
  const track = await one.addTrack(wy);
  await one.play(track,{attemptId:'once'});
  await two.play(track,{attemptId:'once'});
  assert.equal(sends,1);
  await assert.rejects(two.play(track,{attemptId:'conflict'}),{status:409});
});

test('已确认切歌的任务不会堵住重启后的队首', async t => {
  const dataDir = await temporary();
  const opts = {dataDir};
  const [one] = providers(t,opts);
  const track = await one.addTrack(wy);
  await one.play(track,{attemptId:'once'});
  one.report({attemptId:'once',trackId:track.id,state:'paused'});
  await one.stop({attemptId:'once'});
  const [reopened] = providers(t,opts);
  await reopened.play(track,{attemptId:'next'});
  assert.equal(reopened.pending().attemptId, 'next');
});

test('只清退没有派发记录的尝试，迟到命令和无关的活动声源均受保护', async t => {
  const dataDir = await temporary();
  const [one] = providers(t,{dataDir});
  const track = await one.addTrack(wy);
  assert.equal(one.retireUnsent('crash-gap'),true);
  await assert.rejects(one.play(track,{attemptId:'crash-gap'}),{status:409});
  await one.play(track,{attemptId:'opened'});
  assert.equal(one.retireUnsent('other-gap'),false);
  assert.equal(one.retireUnsent('opened'),false);
  assert.equal(one.pending().attemptId,'opened');
  one.report({attemptId:'opened',trackId:track.id,state:'ended'});
  assert.equal(one.retireUnsent('other-gap'),true);
  await one.play(track,{attemptId:'second'});
  one.report({attemptId:'second',trackId:track.id,state:'ended'});
  const [reopened] = providers(t,{dataDir});
  assert.equal(reopened.retireUnsent('opened'),false);
  assert.equal(reopened.retireUnsent('crash-gap'),true);
  await assert.rejects(reopened.play(track,{attemptId:'opened'}),{status:409});
});

const powershell = process.env.BILISONGBOX_TEST_PWSH || (process.platform === 'win32' ? 'powershell.exe' : undefined);
test('Windows 网易云保留注册的 --webcmd= 传参格式，拒绝额外参数和错误程序', {skip:!powershell}, async t => {
  const dir = await temporary();
  const helper=path.join(dir,'handler.ps1');
  const nativeScript=fileURLToPath(new URL('../src/music/native/windows-player.ps1',import.meta.url));
  await writeFile(helper,[
    '. $args[0]',
    '$correct = Get-DeclaredOrpheusCommand \'"C:\\Music Path\\cloudmusic.exe" --webcmd="%1"\'',
    '$other = Get-DeclaredOrpheusCommand \'"C:\\bad.exe" --webcmd="%1"\'',
    '$extra = Get-DeclaredOrpheusCommand \'"C:\\cloudmusic.exe" --webcmd="%1" --extra\'',
    '$unbalanced = Get-DeclaredOrpheusCommand \'"C:\\cloudmusic.exe" --webcmd="%1\'',
    '@{exe=$correct.exe; option=$correct.option; rejected=(!$other -and !$extra -and !$unbalanced)} | ConvertTo-Json -Compress'
  ].join('\n'));
  const {stdout}=await promisify(execFile)(powershell,['-NoProfile','-NonInteractive','-File',helper,nativeScript],{timeout:10000});
  assert.deepEqual(JSON.parse(stdout.trim()),{exe:'C:\\Music Path\\cloudmusic.exe',option:'--webcmd=',rejected:true});
});

test('PowerShell 能识别已注册的网易云命令和 QQ 官方链接并拒绝无关处理程序', {skip:!powershell}, async t => {
  const dir = await temporary();
  const helper = path.join(dir, 'test-native.ps1');
  const nativeScript = fileURLToPath(new URL('../src/music/native/windows-player.ps1', import.meta.url));
  await writeFile(helper, [
    '. $args[0]',
    '$good = Get-DeclaredOrpheusCommand \'"C:\\Program Files\\NetEase\\cloudmusic.exe" --webcmd "%1"\'',
    '$foreign = Get-DeclaredOrpheusCommand \'"C:\\Other.exe" "%1"\'',
    '$extra = Get-DeclaredOrpheusCommand \'"C:\\cloudmusic.exe" "%1" --extra\'',
    '$song = Get-OfficialQqId "https://i2.y.qq.com/a/song/0039MnYb0qxYhV"',
    '$other = Get-OfficialQqId "https://y.qq.com@localhost/n/ryqq/songDetail/0039MnYb0qxYhV"',
    '@{exe=$good.exe; option=$good.option; rejected=(!$foreign -and !$extra -and !$other); mid=$song} | ConvertTo-Json -Compress'
  ].join('\n'));
  const result = await promisify(execFile)(powershell, ['-NoLogo','-NoProfile','-NonInteractive','-File',helper,nativeScript],{timeout:10000});
  assert.deepEqual(JSON.parse(result.stdout.trim()), {exe:'C:\\Program Files\\NetEase\\cloudmusic.exe',option:'--webcmd',rejected:true,mid:'0039MnYb0qxYhV'});
});

test('Windows 探测把程序、可用的点播控件与媒体会话分别回报，关闭接管时不访问 QQ 界面', {skip:!powershell}, async t => {
  const dir = await temporary();
  const helper = path.join(dir, 'probe.ps1');
  const script = fileURLToPath(new URL('../src/music/native/windows-player.ps1', import.meta.url));
  await writeFile(helper, [
    '. $args[0]',
    'function Test-PlayerInstalled([string]$name) { $true }',
    'function Get-QqWindow { $script:visits++; return "window" }',
    'function Get-QqSearchControls($root) { if ($script:inaccessible) { throw "window not accessible" }; if ($script:ready) { return @{button="search"} } }',
    'function Get-PlayerSession([string]$appId) { $script:reads++; return @{appId=$appId} }',
    '$script:visits=0; $script:reads=0; $script:ready=$false',
    '$request=@{provider="qqmusic";appId="QQMusic.exe";checkDispatch=$false;checkObservation=$false}',
    '$off = Get-PlayerCapabilities $request',
    '$offVisits=$script:visits; $offReads=$script:reads',
    '$request.checkDispatch=$true; $request.checkObservation=$true',
    '$window=Get-PlayerCapabilities $request',
    '$script:ready=$true; $ready=Get-PlayerCapabilities $request',
    '$script:inaccessible=$true; $locked=Get-PlayerCapabilities $request',
    '@{off=$off;offVisits=$offVisits;offReads=$offReads;window=$window;ready=$ready;locked=$locked} | ConvertTo-Json -Depth 4 -Compress'
  ].join('\n'));
  const result = await promisify(execFile)(powershell, ['-NoLogo','-NoProfile','-NonInteractive','-File',helper,script],{timeout:10000});
  const view = JSON.parse(result.stdout.trim());
  assert.deepEqual([view.off.detected, view.off.dispatch, view.off.observation, view.offVisits, view.offReads],
    [true, false, false, 0, 0]);
  assert.deepEqual([view.window.detected, view.window.dispatch, view.window.observation], [true, false, true]);
  assert.deepEqual([view.ready.detected, view.ready.dispatch, view.ready.observation], [true, true, true]);
  assert.deepEqual([view.locked.detected, view.locked.dispatch, view.locked.observation], [true, false, true]);
});
