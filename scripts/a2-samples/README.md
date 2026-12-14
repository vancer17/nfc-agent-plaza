# A2 门店样片

三条样片的图像由本目录的 Python 程序原创绘制，素材均为槐序面馆的场景演示插画。输出采用 720 × 1280、24 fps、H.264，封面取成片首帧。门店原版为静音、无烧录文字，A2 草稿另有可编辑的文字和镜头顺序。

| 工程 | 时间 | 素材 |
| --- | --- | --- |
| 一碗面上桌 | 9 秒 | 红烧牛肉面、葱油拌面、窗边桌台 |
| 窗边的一顿午饭 | 12 秒 | 窗边桌台、红烧牛肉面、窗边桌台 |
| 今天点了什么 | 10 秒 | 葱油拌面、红烧牛肉面、窗边桌台 |

## 重新制作

在 Debian 安装 Node 24、npm、ffmpeg（含 ffprobe）、chromium、python3-cairo、python3-pil、fonts-noto-cjk。使用 OpenChatCut 社区版 v0.2.17，提交为 `72ddb3300cda4ed31cbd0bccbfc94fb29b8cffca`。按 [OpenChatCut 安装说明](../../third-party/openchatcut/README.md) 准备独立检出目录（默认 `$HOME/openchatcut-a2`），在该目录运行以下命令。

```bash
ONNXRUNTIME_NODE_INSTALL=skip ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci --no-audit --no-fund
```

门店镜头顺序、时长和平台文案共用仓库的 `src/config/a2-scenes.json`。从 AI 超市仓库根目录执行下列命令。若引擎目录不同，请为 `render.py` 指定 `--occ`。

```bash
python3 scripts/a2-samples/draw_scenes.py public/a2
python3 scripts/a2-samples/render.py
```

`render.py` 每次新建可编辑的源工程，导入镜头、编辑时间线、导出并用 ffprobe 核对分辨率与实际帧数。既有源工程仍在资料库中，可供复查。每条样片检查通过后原子替换同名视频、封面。最后一次完整制作的工程与时间线 ID 在 `~/.local/share/a2-occ-samples/a2-samples.json` 中。上传文件和母版工程均保存在私有制作资料库。

`--recipe` 可以指向另一份同结构 JSON 清单。图片镜头使用 `asset`、`seconds`；视频镜头可额外使用 `inSeconds` 指定素材入点；每条样片可设置 `caption` 添加独立的封面文字轨。设置 `silent: true` 将去掉音轨。换一套素材或试验导出时可同时指定 `--assets`、`--output`、`--library`，避免更新门店上线样片。

## 在本机打开母版

先在本地环境中设置样片制作所用的 `OPENCHATCUT_DEV_PROFILE_ID`，并使用制作时的资料目录。以下示例采用默认引擎与资料目录，从 AI 超市仓库根目录执行，访问 `http://127.0.0.1:5199/`。编辑器仅监听回环地址。

```bash
plaza_dir="$PWD"
cd "$HOME/openchatcut-a2"
BROWSER=none \
OPENCHATCUT_DEV_PROFILE_ID="${OPENCHATCUT_DEV_PROFILE_ID:?请先设置本地制作资料 ID}" \
OPENCHATCUT_DATA_DIR="$HOME/.local/share/a2-occ-samples" \
AGENT_IMPORT_ROOTS="$plaza_dir/public/a2" \
CC_BROWSER_EXECUTABLE=/usr/bin/chromium \
npm run dev:shared -- --host 127.0.0.1
```
