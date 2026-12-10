# BiliSongBox · B 站弹幕点歌台

## 1. 下载、解压并启动

在 [Releases 的 Assets](https://github.com/iryuko/BiliSongBox/releases) 下载对应的 ZIP。网易云查歌用的官方 CLI 已装在便携包里，解压即可使用。[CLI 软件包](https://www.npmjs.com/package/@music163/ncm-cli/v/0.1.7)

| 系统 | 选哪个 ZIP | 怎么打开 |
| --- | --- | --- |
| Windows | Intel / AMD 选 `windows-x64`，骁龙等 ARM 电脑选 `windows-arm64` | 右键 ZIP → **全部解压** → 打开 `BiliSongBox` 文件夹 → 双击 `启动点歌机.cmd` |
| macOS | M 系列芯片选 `macos-arm64`，Intel 芯片选 `macos-x64` | 双击 ZIP 解压 → 打开 `BiliSongBox` 文件夹 → 双击 `启动点歌机.command` |

保持启动窗口打开，用 **Chrome 或 Edge** 打开[本机点歌台](http://127.0.0.1:17321/console)。在电脑上安装并登录要用的音乐客户端，再到点歌台左侧 **连接设置 → 音乐平台**，按下面对应的平台操作。

## 2. 连接网易云音乐

1. **获取密钥。** 登录网易云开放平台，进入 **应用管理 → 云音乐CLI → 进入应用详情**。如果页面显示「初始化应用」，先点它，再复制同一应用的 **AppID** 和 **PrivateKey**。首次使用先完成个人入驻。[应用管理](https://developer.music.163.com/st/developer/controlCenter/appManage) · [个人入驻](https://developer.music.163.com/st/developer/apply/account?type=INDIVIDUAL)
2. **导入凭据。** 在点歌台的「网易云音乐」卡片展开 **配置网易云开放平台凭据**，分别粘贴两项，点 **保存网易云凭据**。点 **网易云目录授权**，用手机网易云音乐 App 扫码确认。
3. **启用播放。** 勾选 **使用网易云官方目录查歌** 和 **轮到队首时调用网易云客户端播放**，点 **保存并使用网易云点歌**。在「测试在线查歌」选网易云，输入歌名，点 **测试查歌与客户端**。

## 3. 连接 QQ 音乐

1. 登录腾讯的授权页，复制自己账号的查询 Key（以 `qmk-` 开头），粘贴到点歌台的 **QQ 音乐查询 Key**。[获取 QQ 音乐查询 Key](https://y.qq.com/n/ryqq_v2/qqmusic_skills)
2. Windows 勾选 **轮到队首时调用 Windows 的 QQ 音乐客户端**，点 **保存并使用 QQ 音乐点歌**。Mac 也点保存，轮到歌曲时点 **打开官方歌曲**，在 QQ 音乐客户端播放。

使用任一平台时，如果点歌台出现 **客户端播放确认**，听到歌曲后点 **已开始**，播完点 **已播完**，队列就会继续。

## 4. 连接 B 站直播间

1. 在 **连接设置 → B 站直播间** 粘贴直播间网址或房间号，点 **保存房间**。
2. 用同一个浏览器打开 `chrome://extensions`（Chrome）或 `edge://extensions`（Edge）。开启 **开发者模式**，点 **加载已解压的扩展程序**，选择刚解压的 `BiliSongBox/browser-extension` 文件夹。
3. 刷新点歌台和已打开的直播间页面。回到点歌台点 **配对当前浏览器 → 打开直播间**，保持直播间的弹幕列表可见。
4. 看到 **正在监听** 后，让观众发一条 `点歌 晴天 周杰伦`。歌手可省略。回到 **点歌台 → 点歌队列** 就能看到这条请求。
