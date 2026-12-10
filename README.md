# BiliSongBox · B 站直播点歌台

观众发送 `点歌 晴天` 或 `点歌 晴天 周杰伦`，歌曲就进待播队列，后台按主播设置先查首选音乐平台、再查其他音乐平台，最后查本机歌曲。找到匹配版本就停止继续查找，轮到队首才调用对应的播放器。主播可以随时加歌，也可以上移、下移或置顶待播歌曲。刷新或重启后仍保留原单号和调整过的顺序。

## 下载测试版

1. 在 [GitHub Releases](https://github.com/iryuko/BiliSongBox/releases) 中展开对应版本的 **Assets**。普通 Intel / AMD 64 位 Windows 电脑选 `windows-x64.zip`，Windows ARM 电脑选 `windows-arm64.zip`。Mac 的 M 系列芯片选 `macos-arm64.zip`，Intel 芯片选 `macos-x64.zip`。Windows 可在「设置 → 系统 → 关于 → 系统类型」查看架构。
2. 将下载的 ZIP **全部解压**到当前用户可写入的文件夹。Windows 双击里面的 `启动点歌机.cmd`，Mac 双击 `启动点歌机.command`，保持启动窗口打开。便携包自带 Node.js 和运行依赖，首次本地试听也可以离线。GitHub 另列的 **Source code** 是开发用源码，启动方式见下文。
3. [打开本机点歌台](http://127.0.0.1:17321/console)，点「启用本机播放」，在「主播加歌」输入 `星轨 SongBox` 并加入队列。听完后在「最近记录」查看结果。这首随附短曲可以在连接 B 站或音乐账号之前试听。
4. 要试真实弹幕，按下一节配对浏览器扩展。需要反馈问题时，可在 [GitHub Issues](https://github.com/iryuko/BiliSongBox/issues) 写明操作系统、使用的版本或提交号、复现步骤和实际表现。

更新便携包时，先关闭旧点歌机的启动窗口，将新版解压到新目录，再将旧目录的 `data` 文件夹和自己创建的 `.env` 复制进去。队列、音乐授权等本机数据保存在这里。浏览器扩展如果仍指向旧目录，请在扩展管理页重新加载新版目录并核对配对状态。

## 在 Mac 上从直播间网页点歌

1. 双击项目文件夹里的 `启动点歌机.command`。如果从 HTML 预览进入，点「打开点歌台」。在 **Chrome 或 Edge** 的点歌台左侧展开「连接设置」，点「B 站直播间」，粘贴直播间网址并保存。[本机点歌台](http://127.0.0.1:17321/console)
2. 在「从直播间网页接收」展开安装步骤。打开 `chrome://extensions` 或 `edge://extensions`，开启开发者模式，选择「加载已解压的扩展程序」，选本项目的 `browser-extension` 文件夹。设置页有「复制文件夹路径」。刷新点歌台和已经打开的直播间，点「配对当前浏览器」，再点「打开直播间」。配对保存在这台电脑，换绑房间后重新配对。[浏览器扩展目录](browser-extension)
3. 保持房间标签页打开，让它显示聊天列表。要试听随项目附带的歌曲，先在点歌台点「启用本机播放」。看到网页连接显示「正在监听」后，从有发言权限的观众账号发一条新的 `点歌 星轨 SongBox`。再在「主播加歌」输入「雨后」，就能看见两首歌在同一个队列里依次播放。聊天列表打开前的旧弹幕不会补播。
4. 要用自己的音乐账号，在左侧「连接设置」点「音乐平台」，选择网易云或 QQ 音乐，按卡片完成目录授权并点「保存并使用」。用「测试查歌与客户端」输入一首歌，核对在线结果和客户端检测，再让观众用同样的歌名点单。日常点歌无须逐首登记链接。[本机音乐平台设置](http://127.0.0.1:17321/console#music)

网页扩展只读取当前房间页面新增的普通点歌。关闭房间、浏览器休眠或网站改变聊天列表结构时，设置页会显示网页连接或面板识别状态。需要在关闭网页后继续收单时，可以同时配置官方实时，或接入有普通弹幕正文的日志。Mac 上可以验证收单、调序和播放。观众能否听见音乐，要用实际推流软件、采集音轨和观众端另外验证。

## 从源码启动和本机试播

1. 使用源码时先安装包含 npm 的 Node.js 24。Mac 双击 `启动点歌机.command`，Windows 双击 `启动点歌机.cmd`。首次会安装运行依赖，随后打开本机控制台。本目录已安装依赖时，也可以直接运行 `node src/server.js`。使用 `.env` 配置时用 `npm start` 或启动器。[Node.js 下载](https://nodejs.org/en/download)
2. 在控制台点 **启用本机播放**。展开「曲库」，点「星轨」填入歌名，再点「加入队列」。用同样的方式加「雨后」。两首都是随项目附带的原创短音频，各约 4.64 秒。第一首播放时可以看见第二首排队，播放完成后两首进入「最近记录」。一个标签页持有声音输出，其他窗口可以查看和操作。[本机控制台](http://127.0.0.1:17321/console)
3. 在 OBS 或直播姬支持的浏览器源中填入展示地址。透明叠加页只显示曲目信息。本地试听时采集播放标签页或其输出设备，用网易云或 QQ 音乐时采集对应音乐客户端。正式开播前用本地录制及另一台设备复听。[直播展示页](http://127.0.0.1:17321/overlay)

也可在项目根目录运行以下命令。按 Ctrl+C 停止服务。端口、数据目录、曲库目录等设置见 `.env.example`，复制为 `.env` 后填写，重启生效。

```sh
npm ci
npm start
```

## 接网易云音乐或 QQ 音乐

先在电脑的音乐客户端登录。打开点歌台左侧「连接设置」里的「音乐平台」，在「查歌顺序」里选择优先检索的平台。观众和主播加歌都只需输入歌名，可加歌手。

- **网易云音乐。** 展开「配置网易云开放平台凭据」，填写个人应用的 App ID 和 Private Key，点「保存网易云凭据」。接着点「网易云目录授权」，用手机网易云音乐 App 的「扫一扫」扫描点歌台上的二维码并确认。「测试查歌与客户端」中选择网易云，试搜一首熟悉的歌，再点「保存并使用网易云点歌」。点歌台已随包安装官方目录工具。Mac 上勾选客户端点播后，轮到该单会调用网易云。听到正确版本时点「已开始」，播完点「已播完」，队列才会继续。[申请网易云开放平台凭据](https://developer.music.163.com/st/developer/apply/account?type=INDIVIDUAL)
- **QQ 音乐。** 在同一页面填写腾讯个人查询 Key，点「保存并使用 QQ 音乐点歌」，再选 QQ 测试查歌。Mac 上系统会给出该单的官方歌曲链接，需要在 QQ 音乐客户端播放并确认结束。Windows 提供客户端点播和播放状态回读选项。[腾讯音乐个人查询授权](https://y.qq.com/n/ryqq_v2/qqmusic_skills)

日常发送 `点歌 晴天 周杰伦` 即可，歌手可省略。旧版的指定平台口令仍可使用。`点歌 Hotel California` 保留整个英文歌名，`点歌 晴天 - 周杰伦` 可显式标出歌手。多个版本会在原排号显示候选，轮到后给主播 30 秒选择。

| 可用路径 | 怎样使用 |
| --- | --- |
| 已知歌曲与人工点播 | 在曲库选择平台，可从官方搜索页找到歌曲，登记**单曲详情链接、歌名、歌手**，以及可选的专辑和版本。已经点过但等待登记的那条可以在原排号重新检索。轮到后打开官方歌曲，在已登录的客户端核对并播放，在控制台确认开始、结束，或先在客户端暂停再确认停声、切歌。 |
| 平台目录检索 | 网易云使用随包安装的官方 `@music163/ncm-cli@0.1.7`。QQ 使用腾讯音乐官方个人查询接口的 Key。可选的 Brave Search Key 用于查找已公开索引的官方歌曲页，检索覆盖取决于索引。上述路径均保留查到的具体曲目和版本。 |
| 原生客户端点播 | 网易云在 macOS 或 Windows 可显式启用按曲目 ID 派发。Windows 的 QQ 音乐可显式启用通过可访问控件选择唯一匹配项。Windows 还能选择回读指定应用的曲目与进度。客户端版本、专辑信息、回报的时间线不足以确认时，控制台留给主播核对。macOS 的网易云派发后使用人工回报。 |
| 本地音乐 | 将 `BILISONGBOX_MUSIC_DIR` 指向自己的目录后重启。支持顶层的 WAV、MP3、M4A、OGG、FLAC、AAC、WebM，实际解码取决于当前浏览器。文件名 `歌名 - 歌手.mp3` 会分成歌名和歌手。 |

平台检索使用独立的授权或公开曲库，客户端账号负责实际播放。无需把音乐账号的密码或 Cookie 交给点歌台。付费曲、试听、下架曲以及直播用曲范围以实际账号和平台授权为准。初次启动使用人工点播。各平台的检索授权、自动点播开关和 Windows 客户端试播步骤见[音乐平台配置](src/music/native/README.md)。[网易云官方工具](https://github.com/NetEase/skills) · [腾讯音乐官方查询工具](https://github.com/tencentmusic/qqmusic-skills)

## 设置弹幕来源

左侧「连接设置」里的「B 站直播间」列出三种可以并行工作的来源。保存后自动接单。主播在点歌台直接加歌，和输入来源的连接互相独立。「测试接收」提供一条可选的诊断短语。

- **直播间网页。** 通过已配对的浏览器读取指定房间新出现的普通点歌。扩展只向本机点歌服务传递点歌内容。见上方 Mac 操作步骤。
- **B 站开放平台。** 开发者需要已获普通弹幕权限的项目 ID、Access Key ID 和 Access Key Secret，主播提供本人的身份码。官方回复的长房号用于核对目标房间。如果已填短号，连接提示会给出平台返回的长号，确认这是自己的房间后可在顶部保存。连接后可看到长连接鉴权、两种心跳回复及最近弹幕。[B 站官方接入示例](https://github.com/bilibili-openplatform/OpenLive_CSharpDemo#使用方法) · [领取主播身份码](https://play-live.bilibili.com/)
- **弹幕日志。** 选择 UTF-8 文件并保存。首先从末尾监听，重启后从已提交的位置恢复。支持带房号的统一 JSONL、官方普通弹幕对象、带来源房号的 `DANMU_MSG`，以及弹幕姬 DanmuLog 插件按房号和日期生成的 `Log-房号-YYYYMMDD.txt`、`Data-房号-YYYYMMDD.txt`。普通诊断输出只有时间和报错时，无法还原观众点歌。真实直播姬版本的私有格式需有对应样本。下面给出统一 JSONL 的一行，测试时将 `timestamp` 换成当前毫秒时间戳，并给每条消息不同 ID。[DanmuLog 的实际写入格式](https://github.com/kawayifork/DanmuLog/blob/master/DanmuLog/Plugin.cs)
- **多来源同时在线。** 同一房间的同一个平台消息 ID 只入队一次。网页和一部分文本日志没有可与官方比较的消息 ID，系统优先接收已鉴权的官方弹幕。日志近期收到本房弹幕时，网页也保持备用监听。主来源断开后，备用来源收取随后出现的新点歌。来源之间不会按歌名猜测重复。

```json
{"id":"viewer-001","roomId":"10001","userId":"viewer-a","username":"测试观众","text":"点歌 星轨 SongBox","timestamp":1700000000000}
```

### 在 Windows 复现一次日志点歌

在项目目录打开 PowerShell，依次运行下面三行。这个端口使用独立测试队列和附带的本地曲库。正式工作区的房间和官方凭据只用于正式服务，测试房间在测试控制台单独填写。[测试控制台](http://127.0.0.1:17322/console)

```powershell
$env:BILISONGBOX_PROFILE = 'test'
$env:BILISONGBOX_PORT = '17322'
node src/server.js
```

另开一个 PowerShell 窗口，运行下面的代码。最后一行会打印本次测试文件的绝对路径。每次调用函数都会追加一条有独立 ID 的弹幕。

```powershell
$logPath = Join-Path ([IO.Path]::GetTempPath()) ('songbox-' + [guid]::NewGuid().ToString('N') + '.jsonl')
$utf8 = [Text.UTF8Encoding]::new($false)
[IO.File]::WriteAllText($logPath, '', $utf8)
function Add-SongBoxTestLine([string]$text) {
    $event = [ordered]@{
        id = [guid]::NewGuid().ToString('N')
        roomId = '10001'
        userId = 'viewer-a'
        username = '测试观众'
        text = $text
        timestamp = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    }
    [IO.File]::AppendAllText($logPath, (($event | ConvertTo-Json -Compress) + [char]10), $utf8)
}
$logPath
```

在测试控制台打开「连接设置 → B 站直播间」，房间填 `10001`，展开「从弹幕日志接收」，粘贴文件路径并保存。回到点歌台点「启用本机播放」。在第二个窗口运行下面两行，预期看到「星轨」先播，「雨后」等待，最后两条都有播放完成记录。

```powershell
Add-SongBoxTestLine '点歌 星轨 SongBox'
Add-SongBoxTestLine '点歌 雨后 SongBox'
```

## 查看停在哪里

| 表现 | 查什么 |
| --- | --- |
| 弹幕可见，点歌台没反应 | 在直播间设置查看房间和监听状态。网页看扩展配对、房间标签页及弹幕面板。官方连接看鉴权及两个心跳，日志看文件、已读位置及解析错误。可选的「测试接收」能核对日志或官方通道。 |
| 歌排在第一位却没播 | 看队首的待选版本、检索原因，以及是否打开了本机播放或平台人工确认。暂停派歌会让当前歌继续，随后保留后续请求。 |
| 音乐软件收到指令，但播放没推进 | 核对当前客户端、曲目和进度。软件重启时先核对未完成的尝试。无法确认的派发会保留记录，主播核对停声后可跳过。 |
| 主播能听见，观众没声音 | 看直播软件实际采集的应用、设备和音轨。在控制台看到客户端播放进度，只能确认播放器这一段。 |

数据默认在 `data/live`，测试模式在 `data/test`。每个数据目录仅允许一个服务实例写入。控制台只监听本机回环地址。`GET /api/v1/health` 可查询进程状态，会话内的 `GET /api/v1/state` 可检查队列、能力和来源。`GET /api/v1/debug/traces/{requestId}` 给出该单的状态变化。控制台写请求使用同源会话、JSON 和 `X-Songbox-Request: 1` 请求头。

用浏览器调试单条请求时，先打开控制台建立会话，然后在同一浏览器、同一端口访问 `/api/v1/state`。在 `queue` 或 `recent` 中找到这一单的 `requestId`，将其代入轨迹地址，即可看到从接单到当前状态的时间和原因。

在浏览器开发者工具的「网络」中，可以点击一次控制台按钮，再核对它发出的请求和响应。

| 想验证的动作 | 本机接口与可观察结果 |
| --- | --- |
| 配对和接收网页点歌 | 「配对当前浏览器」调用 `POST /api/v1/browser/pair`。保持房间页打开，状态中的 `browser.panelReady` 应为 `true`。新发一条点歌，检查 `browser.lastAcceptedAt` 以及同一时刻新增的单号。 |
| 读取日志和官方弹幕 | 保存房间或日志调用 `POST /api/v1/settings`，保存官方项目调用 `POST /api/v1/connections/bilibili`。看 `source.channels.logtail` 的已读位置，或 `source.channels.openlive` 的鉴权和最近两种心跳回复。 |
| 验证平台真的能查歌 | 「测试查歌与客户端」调用 `POST /api/v1/connections/netease/test` 或 `/api/v1/connections/qqmusic/test`。响应中的 `catalog` 给出在线命中数、精确匹配数和目录授权状态，`desktop` 给出本机客户端状态。这个按钮只做检测。 |
| 验证待播顺序 | 主播加歌调用 `POST /api/v1/queue`，上移等操作调用 `POST /api/v1/queue/{单号}/move`。看控制台及 `GET /api/v1/display` 的新顺序，刷新后应一致。 |

本机保存的直播项目密钥、查询 Key 和网易云目录凭据会随工作区数据一同备份。分享排障信息时用单条请求的状态和原因，保管好 `data/` 目录。

## 复跑验证

```sh
npm ci
npm test
npx playwright install chromium
npm run test:browser
```

`npm test` 覆盖队列、检索、来源协议、真实 SQLite、HTTP 和前端播放器逻辑。浏览器测试启动临时实例，经过正常设置页、真实追加的日志以及实际 HTML 音频元素播放两首曲子，退出后清理测试数据。已安装 Google Chrome 时，可设环境变量 `BILISONGBOX_CHROME_CHANNEL=chrome` 使用它的独立测试会话。将 `BILISONGBOX_REAL_HEARTBEAT=1` 传给 `node --test tests/sources.test.js` 会额外用生产计时在回环模拟平台运行约 40 秒。`npm run test:reference` 的上游固定提交和复跑准备见原计划。[全栈计划与真机验收清单](docs/superpowers/plans/2026-12-04-bili-songbox.md)
