# 网易云网页版点歌实测

2026 年 12 月 15 日，在 macOS 上对比了已授权的网易云 CLI、未登录的网易云网页和点歌台内置播放器。下面的网页结果只代表测试当时的网络与账号状态。

## 怎样复测

1. 在「连接设置 → 音乐平台」选择「使用网页版（免 CLI）」。v0.1.4 新安装默认已开启。
2. 在「测试在线查歌」依次输入 `vice Proof Nation`、`又三郎 ヨルシカ`、`Ever be my love 山田タマル`，记录首选歌手和音频检测结果。测试只探测音频开头，不会出声。
3. 在 Chrome 或 Edge 的扩展管理页加载体验版的 `browser-extension` 文件夹，刷新点歌台。使用同一浏览器和同一用户资料登录 [网易云网页](https://music.163.com/)，回到点歌台，点「连接浏览器」并允许访问网易云网站。
4. 点「检查网页登录」，确认显示「网易云网页已登录」。用同一批歌再测一次。如果已登录仍无地址，请记录歌名和返回码即可。无需提供 Cookie、密钥、二维码或音频地址。
5. 回到点歌台，点一次「启用播放」，在主播加歌框输入歌名和歌手，或发送弹幕 `点歌 vice Proof Nation`。歌曲轮到队首才请求音频。直播软件可使用点歌台的直播专用音频源，或直接采集浏览器声音。
6. 需要撤销时点「断开浏览器」。这会移除本机点歌台的音乐连接，并请求撤销扩展的网易云可选网站权限。网站本身的登录状态由浏览器管理。

## 同一首歌，在三个入口的结果

| 歌曲及网易云单曲 ID | CLI 目录 | 网页访客 | Mac 客户端 |
| --- | --- | --- | --- |
| [vice · Proof Nation](https://music.163.com/song?id=2726109987) | 两个标记均为 false | fee=1，返回 -110，无音频地址 | 用户确认完整播放 |
| [又三郎 · ヨルシカ](https://music.163.com/song?id=1850977722) | 两个标记均为 false | fee=1，返回 -110，无音频地址 | 用户确认完整播放 |
| [Ever be my love · 山田タマル](https://music.163.com/song?id=489970554) | 歌手作品中找到，两个标记均为 false | fee=8，返回 200，点歌台完整解码约 182 秒 | 未核对 |

这里的两个标记是 `visible` 和 `playFlag`。三首在 CLI 还都显示 `plLevel=none` 和 `userMaxBr=0`。[网易云的 CLI 说明](https://github.com/NetEase/skills/blob/master/netease-music-cli/SKILL.md#L81-L85)要求将 visible 为 false 的结果视为不可播放。平台没有在这些记录里说明逐曲原因。网页的 fee 分类可参考[社区整理的字段说明](https://netease-cloud-music-api.th911.dpdns.org/docs/)，单看分类或返回码无法断定同一账号在其他端的权限。

原版内置播放器使用 CLI 查目录，再用无登录信息的公开外链找音频。CLI 目录授权和桌面客户端登录都不会自动传给这个外链。新版可完全独立地使用网页版查歌。实测只搜歌名和加上歌手都能选中上述三个版本。第三首在普通搜索前 50 条里漏掉了，经歌手作品查询补到。翻唱标题里的原唱署名只作检索提示，最终仍核对歌名和歌手。

## 其他点歌机如何做

[彗星号点歌机 Plus 功能介绍，约 10 到 22 秒](https://www.bilibili.com/video/BV1BLutzEEHg/?t=10)展示了 QQ 音乐、酷狗音乐和网易云音乐的登录状态，可同时使用多个平台。公开视频没有披露底层接口，无法确定某场直播用的账号、音源或协议。

[卡西米尔唱片机的歌源文档](https://wiki.biliaudiobot.com/user/features/source.html)列出多个平台的扫码登录。它的开源音乐组件将[登录](https://github.com/AynaLivePlayer/miaosic/blob/main/providers/netease/login.go#L29-L53)、[搜索](https://github.com/AynaLivePlayer/miaosic/blob/main/providers/netease/media.go#L76-L101)和[按歌曲 ID 取得播放地址](https://github.com/AynaLivePlayer/miaosic/blob/main/providers/netease/media.go#L134-L159)分开实现。[Yumi 的网易云实现](https://github.com/c-basalt/yumi-player/blob/69f7639c4d10271c99b46fa196fef0c54ea7af65/backend/api/neteasemusic.py#L110-L117)还会检查试听标记。

## 验证边界

- 网页模式按歌名查目录，已连接时由浏览器向网易云请求该 ID 的播放地址。扩展没有读取 Cookie 的权限。检查登录时只回报登录状态，临时音频地址只在本机本次播放期间使用。浏览器站点权限和第三方 Cookie 设置可能影响会话，[Chrome 开发者文档](https://developer.chrome.com/docs/extensions/develop/concepts/storage-and-cookies)说明了适用条件。
- 真实访客测试使用隔离的静音 Chromium。前两首未取得完整地址并自动跳过，第三首用加速播放走到结束事件，检测到非零音频波形。该测试没有检验扬声器或直播采集。
- 已用临时测试会话核对浏览器的请求行为。真实会员登录后前两首能否返回完整音频仍待核对。若有试听标记、时长明显过短、ID 不一致或地址不受信任，程序只尝试同名同歌手的本地文件，找不到就跳过。
- 网页接口没有稳定性保证。QQ 音乐沿用原有目录查询，酷狗尚未接入。
