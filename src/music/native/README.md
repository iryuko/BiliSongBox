# 旧版桌面客户端模式

v0.1.3 默认在点歌台播放。常规安装和使用请看[项目说明](../../../README.md)。本文仅适用于在 `.env` 设置 `BILISONGBOX_PLAYER=desktop` 并重启后启用的旧模式。

在点歌台点「连接音乐平台」，选择主播常用的平台。观众发 `点歌 歌名` 或 `点歌 歌名 歌手` 后，点歌机先保存排号，再查在线目录。轮到队首时，已启用点播的连接器才向客户端发送目标曲目。主播在音乐客户端登录，直播姬采集该客户端的声音。

## 一次授权后按歌名查找

| 平台 | 在「连接设置」中操作 | 如何验证 |
| --- | --- | --- |
| QQ 音乐 | 打开「获取腾讯音乐查询 Key」，登录腾讯页面，把签发给自己的 Key 粘贴到 QQ 音乐卡片。点「保存并使用 QQ 音乐点歌」。[腾讯申请入口](https://y.qq.com/n/ryqq_v2/qqmusic_skills) | 在「测试在线查歌」中选 QQ 音乐，输入歌名和歌手，点「测试查歌与客户端」。腾讯返回的 MID、歌名、歌手和详情链接用于匹配观众的点歌。[腾讯官方调用说明](https://github.com/tencentmusic/qqmusic-skills/blob/2ddf885da49ed820ba171ebea607588e63249ae1/qqmusic/SKILL.md) · [单曲搜索字段](https://github.com/tencentmusic/qqmusic-skills/blob/2ddf885da49ed820ba171ebea607588e63249ae1/qqmusic/discover.md) |
| 网易云音乐 | 从网易云开放平台办理应用凭据。在网易云音乐卡片展开「配置网易云开放平台凭据」，成对填写 App ID 与 RSA Private Key，点「保存网易云凭据」。接着点「网易云目录授权」，用手机网易云音乐 App 扫描点歌台上的二维码并确认。二维码过期时再次点击授权按钮获取新码。点歌机随安装附带官方目录工具。[网易云申请入口](https://developer.music.163.com/st/developer/apply/account?type=INDIVIDUAL) · [网易云官方授权说明](https://github.com/NetEase/skills/blob/master/ncm-cli-setup/SKILL.md) | 选网易云音乐，输入一首熟悉的歌，点「测试查歌与客户端」。授权完成且目录检索成功后，这套凭据即生效。要让未指定平台的弹幕都用网易云，在卡片点「保存并使用网易云点歌」。目录提供公开数字 ID、歌名、歌手与可用的专辑、时长和可播放标记。[官方查询说明](https://github.com/NetEase/skills/blob/master/netease-music-cli/SKILL.md) · [固定版本的发布包](https://www.npmjs.com/package/@music163/ncm-cli/v/0.1.7) |

测试只查询目录和客户端能力。能看到在线结果表示检索服务可用，精确匹配数量反映这条弹幕按正常点歌规则能命中几个版本。在线目录返回 0 首时可换歌名测试。授权失败、本地登记命中和目录未配置都有单独的提示。已检测到客户端只代表找到了程序或媒体会话，账号权益与该曲能否完整播放仍由音乐平台判断。腾讯公布的查询权限适用于个人音乐查询和体验，直播中使用曲目应按相应授权办理。[腾讯用途说明](https://github.com/tencentmusic/qqmusic-skills/blob/2ddf885da49ed820ba171ebea607588e63249ae1/qqmusic/SKILL.md)

网易云表单接收 PEM 或 Base64 格式的 RSA 私钥。点歌机将密钥交给固定版本官方工具，在当前工作区的 `netease-accounts` 私有目录生成加密配置。扫码得到的授权也留在该目录。更换应用凭据时会创建新的目录，待官方登录和查歌均成功后切换。此前的私有授权在此之前仍可接单，已在本机独立配置的官方 CLI 也可继续沿用原来的设置。使用 `BILISONGBOX_NCM_CLI=auto` 可自动识别随应用安装或按 npm 标准位置安装的官方固定版本。原先由管理员设置的 CLI 绝对路径可继续用于独立 CLI 配置。QQ 也可按原有方式通过 `BILISONGBOX_QQ_API_KEY` 配置。

没有配置平台官方搜索时，管理员可设置 `BILISONGBOX_BRAVE_SEARCH_KEY`，用 Brave 的公开网页索引查找歌曲。歌名与歌手会发往 Brave，匹配结果只保留相应平台官网的可辨识单曲链接。索引更新有延迟。[Brave Search 文档](https://api-dashboard.search.brave.com/documentation/services/web-search)

## 补充本地曲目

要保存常点版本或补充在线目录缺失的曲目，可登记歌名、歌手和官方单曲链接。网易云支持 `music.163.com/song?id=…`，QQ 音乐支持 `y.qq.com/n/ryqq/songDetail/…`、`i2.y.qq.com/a/song/…`。短链可以先在浏览器中展开。点歌机保存带平台标识的曲目引用，剥离分享参数。专辑、版本和已知全曲时长可帮助区分录音室版、现场版或试听片段。

登记保存在工作区的 `desktop-music.sqlite` 中。如需补资料，可从原排号打开官方搜索页，登记正确版本后点「重新检索」。手动点播时，先在客户端核对歌名、歌手和版本，听到目标曲目后点「已开始」，完整播完后点「已播完」。切歌前先在原客户端暂停，再点「已在客户端暂停」。

## 轮到时让桌面客户端播放

在对应平台卡片勾选「轮到队首时调用……客户端播放」并保存。Windows 上这也会启用媒体会话回读，两款客户端共用该开关。若只需查看是否已安装，可直接点「测试查歌与客户端」。

| 系统与客户端 | 可选开关 | 实际动作与核对方式 |
| --- | --- | --- |
| macOS、Windows 的网易云音乐 | `BILISONGBOX_NETEASE_HANDOFF=1` | 按网易云公开歌曲页使用的 `orpheus://` 指令提交数字歌曲 ID。macOS 定向唤起 `com.netease.163music`。Windows 读取已注册的协议处理程序，仅在它指向 `cloudmusic.exe` 且命令格式可识别时派发。macOS 无媒体进度回传时，按已知时长估算接歌。[官方单曲页](https://music.163.com/song?id=1403356922) · [该页的客户端唤起逻辑](https://s3.music.126.net/web/s/pt_song_index_7b01779146ea6d788fc29e7595d82870.js) |
| Windows 的 QQ 音乐 | `BILISONGBOX_QQ_UIA=1` | 只在 `QQMusic.exe` 的唯一主窗口中查找可访问的曲目行。要求歌名与歌手吻合，并能核对该行的官方单曲链接或已登记的专辑，再调用该行唯一的「播放」按钮。必要时使用有名称的搜索框与按钮。遇到多个同名结果、界面未暴露这些控件或窗口最小化时，通过控制台详情链接手动点播。[微软 UI Automation](https://learn.microsoft.com/en-us/windows/win32/winauto/uiauto-uiautomationoverview) |
| Windows 的任一客户端 | `BILISONGBOX_WINDOWS_MEDIA=1` | 通过 Windows 媒体会话按应用回读歌名、歌手、专辑、播放状态和时间线。默认分别匹配 `cloudmusic.exe` 与 `QQMusic.exe`。若目标版本的实际 AppUserModelId 不同，可用 `BILISONGBOX_NETEASE_AUMID` 或 `BILISONGBOX_QQ_AUMID` 填入该应用的确切标识。[微软媒体会话文档](https://learn.microsoft.com/en-us/uwp/api/windows.media.control.globalsystemmediatransportcontrolssession) |
| macOS 的 QQ 音乐或其他版本 | 默认人工点播 | 从队首打开官方详情页，在已登录的客户端播放，并在控制台确认开始与结束。 |

Windows 的自动回读需要歌名和歌手吻合，并实际读到推进的媒体位置。若 QQ 音乐在当前播放控制栏公开了与曲名相符的官方单曲链接，点歌机还能核对其中的 MID。其他情况下，媒体会话按专辑或已知时长区分版本，结果标为「媒体信息匹配」。Windows 的脚本受本机 PowerShell 执行策略控制。「检测输出」按进程读取应用输出的设备名称、音量和短时峰值，不更改音量或录制音频。

自动点播时优先匹配原唱。网易云目录的可见性和播放标记不代表桌面账号的最终权限。已启用点播时，点歌机仅向客户端发送公开单曲 ID，由登录账号判断可播性。曲尾停声、自然切歌或重新从头播放时会接下一首。点播请求已发出但缺少实时进度时，有时长的歌曲按估算时间接歌，无法据此确认出声。客户端明确暂停时等待恢复。点播失败、重启后状态未知或缺少时长和进度时，按点歌台提示处理。

## 已核对的范围

本机只读检测到了 macOS 网易云音乐 3.1.14（3459）的安装包和点播协议。自动测试运行了随安装提供的真实网易云 CLI，在临时工作区用新生成的 RSA 密钥写入加密配置并从模拟网关取得授权链接。QQ 网关、Windows 媒体会话与进度使用受控样本，PowerShell 的注册命令解析和能力检测分支在 macOS 上另行执行过。目标 Windows 客户端的实际可访问控件、媒体会话更新时间、账号可播性和直播间音轨仍需在主播的电脑验证。首次试用时分别让 A 播放、在 A 播放期间检索 B，再观察 B 是否只在轮到时启动，并从观众端复听。
