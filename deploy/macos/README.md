# Agent Plaza 私有 Mac 演示版

## 安装与首次演示

使用 Apple Silicon Mac。随包剪辑器要求 macOS 15 或更新版本，完整演示建议使用与构建机相同或更新的 macOS。请给应用和后续视频、快照及回放缓存留足磁盘空间。基础工作台内置 Node、FFmpeg 和 Chromium，演示机无需启动 Docker、安装开发环境或连接原服务器。

1. 从私有交付目录将安装包和校验文件一起复制到 Mac。在终端进入该目录，执行 `shasum -a 256 -c SHA256SUMS`，确认成功。
2. 登录准备演示的 Mac 用户，先退出旧版 Agent Plaza。双击私有 `.pkg`，按系统提示授权安装到当前启动卷。内部验证包没有 Developer ID 签名或公证。若被系统拦截，请先核对来源和摘要，在系统允许时仅对这次安装使用“隐私与安全性”中的“仍要打开”。请保留系统的全局安全设置。
3. 应用会尝试自动启动。若未启动，从“应用程序”打开 **Agent Plaza**，按提示授权访问登录钥匙串。点击菜单栏的店铺图标可再次打开工作台。
4. 在 [本机登录页](http://127.0.0.1:3189/login) 创建首个账号，单独保存恢复码。在“门店管理”注册演示门店、添加点位、选择开放的顾客应用。需要跳转第三方评价平台时，先在门店中绑定对应的门店分享链接。
5. 配好一轮演示后，在菜单栏选择“备份演示快照”。之后每次演示前可选择“恢复演示快照”。若想从空白账号开始，先备份再选择“重置演示数据”。

**保密**　私有包内含百炼 API Key 和百度地图浏览器 AK。持有安装器的人可以提取这两项授权。请仅保存在受控设备，勿上传公共仓库、公开网盘、自动构建或问题附件。分享手机访问时，只发顾客入口。地图 AK 可能受百度控制台的来源限制。真实模型调用需要联网并消耗配额。菜单中的“检查服务状态”只检查配置，未测试云端额度和站点授权。

## 菜单栏和手机

- 服务默认仅监听本机 `127.0.0.1:3189`。菜单支持启停、重启、随登录启动、查看日志和编辑扩展配置。若端口占用，请先确认占用方，应用不会自动关闭其他服务。
- 先在 Mac 上注册账号并开放门店。连接可信的私有网络，选择“允许手机访问”。Mac 在所选私网地址的 TCP 3190 端口提供 HTTPS 顾客页面，拒绝工作台和登录请求。首次使用时可按系统提示授予本地网络权限。
- 通过“在访达中显示手机信任证书”定位本机生成的 `ca.pem`。只在受控测试手机上单独安装并信任该证书，勿分享 `.key` 私钥或整个目录。打开“手机访问二维码”进入已开放的到店评价门店目录。单店或碰卡演示使用门店工作台生成的专属二维码。
- 如有多个网卡，在“编辑扩展配置”中将 `lanAddress` 设为 Mac 当前私网 IPv4，留空则自动选择。换网后重启服务并重新生成顾客二维码。演示结束后关闭手机访问，按需从测试手机移除证书。
- “回放监控视频”选择本地 MP4、MOV 或 WebM 等视频，在预览中画门线和区域，再开始分析。统计使用视频时间，支持进出人次、区域人数、停留及热力。首次分析会联网下载锁定的 Python 依赖与模型，后续可复用。选择的视频和分析结果只在本机处理，临时统计不会写入门店的现场数据。现场实时摄像头仍由原有独立网关及边缘分析服务提供。

文本生成、图片理解和评价回复使用百炼。视频剪辑与报告排版可在本机完成。连镜生成、经营资料授权、可选抠像及额外 Python 工具详见[媒体与经营配置](media.md)。安装器未预置连镜账号、经营数据令牌、现场摄像头地址、开发门店或历史任务。

## 数据、升级与卸载

程序安装在 `/Applications/Agent Plaza.app`。个人数据在 `~/Library/Application Support/Agent Plaza/`，与安装程序分离。菜单操作会等待当前服务停止。进行备份或恢复前应结束监控回放，等待媒体任务完成。

| 位置 | 用途 |
| --- | --- |
| `data/shop-data`、`data/a2-data` | 演示账号、门店、反馈、任务及素材。沿用项目现有格式 |
| `snapshot` | 最近一次本机快照，含账号和门店资料。再次备份会覆盖旧快照 |
| `settings.json` | 本机网络和扩展配置。更改后需重启，未纳入快照 |
| `lan`、`replay`、`cutout` | 本机证书、回放依赖及可选模型。未纳入快照 |
| `~/Library/Logs/Agent Plaza/service.log` | 启停和维护状态，保留一个轮换文件 |
| 登录钥匙串中的 `com.nfcagentplaza.demo` | 导入的两项授权。首次成功写入并回读后清除 `bootstrap.env` |

升级前备份并退出应用，安装新包后仍使用同一用户的数据。恢复会替换当前业务数据，重置会清空当前账号、门店及历史任务，二者均保留快照和机器配置。卸载前关闭登录启动与手机访问，退出应用，再从“应用程序”移走程序。若需彻底清理，先另存必要资料，再移除上述个人目录、日志、钥匙串条目、手机信任证书和私有安装包。

## 开发与验证

从已合并业务改动的主分支派生打包分支。使用干净工作树、Node 24、Python 3.11 以上版本、Xcode 命令行工具和 Homebrew。在 Apple Silicon 上执行以下命令。请使用不含本机 `.env` 或业务数据的独立检出。

```sh
npm ci --no-fund --no-audit
node --test scripts/macos/*.test.mjs
python3 -m unittest discover -s scripts/macos
bash scripts/macos/ffmpeg.sh "$PWD/build/multimedia"
PLAZA_BUILD_TARGET=macos NEXT_TELEMETRY_DISABLED=1 npm run build
bash scripts/macos/package.sh
```

[macOS 工作流](../../.github/workflows/macos-demo.yml) 在独立分支上使用托管 Mac。Intel 作业交叉编译通用菜单并检验安装钩子。Apple Silicon 作业运行完整的应用安装、假值导入、生产服务、转码、剪辑导出、PDF、合成视频客流和升级检查。安装自检脚本限定在临时托管机，避免更改个人 Mac 的默认钥匙串。若有未通过的步骤，即使取得模板也须先排查。工作流只保留无凭证模板、版本、摘要及通用菜单文件两天。

私有装配在持有授权的本机离线完成。在项目外创建本人持有、权限为 0600 的单行键值文件，包含 `ALIBABA_API_KEY` 和 `B1_BAIDU_MAP_AK`，不使用引号或 shell 表达式。核对模板来源、提交及摘要，以下示例取本机构建目录。

```sh
umask 077
private="$HOME/Downloads/Agent-Plaza-private"
mkdir -p "$private"
chmod 700 "$private"
(cd build/output && shasum -a 256 -c SHA256SUMS)
python3 scripts/macos/personalize.py --source build/output/Agent-Plaza-arm64.pkg \
  --env "$HOME/.config/agent-plaza/demo.env" --output "$private/Agent-Plaza-private-arm64.pkg"
(cd "$private" && shasum -a 256 Agent-Plaza-private-arm64.pkg > SHA256SUMS)
```

装配程序只替换安装脚本中的预留文件，校验安装器目录、归档成员、原始载荷及两项授权。拒绝覆盖文件、重复装配和项目内输出。密钥轮换时重新从干净模板装配，不在仓库提交授权或私有安装包。

具有证书时，可在本机构建前设置 `MAC_APP_IDENTITY` 为 Developer ID Application，按需用 `MAC_NOTARY_PROFILE` 公证无凭证的应用。私有装配后设置 `MAC_INSTALLER_IDENTITY` 为 Developer ID Installer，再运行 `bash scripts/macos/release.sh "$private/Agent-Plaza-private-arm64.pkg"`。为新生成的签名包重新生成校验文件。私有安装器不会提交公证，应用公证与整个安装器的公证状态分别核对。
