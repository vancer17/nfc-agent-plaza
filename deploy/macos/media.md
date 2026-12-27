# Mac 剪辑、生成和经营资料

## 本机功能

视频剪辑、预览、H.264 导出和经营报告排版使用应用包内的 FFmpeg、ffprobe、Chromium 与 OpenChatCut。首次运行无需另装浏览器或编辑器。渲染使用预编译网页，各任务的素材链接放在各自的临时目录。进程结束后由内核释放对应作品锁。

## 可选的人物和商品抠像

只有剪辑台的背景替换需要这项扩展。请退出应用，在 Apple Silicon Mac 的原生终端用演示账号安装。先准备 Xcode 命令行工具和 ARM 版 [Homebrew](https://brew.sh/zh-cn/)。若尚未安装命令行工具，先运行 `xcode-select --install` 并等待安装结束。

```sh
brew install opencv@4 onnxruntime
bash "/Applications/Agent Plaza.app/Contents/Resources/web/scripts/macos/cutout.sh"
```

脚本使用应用自带的 uv 准备独立的 Python 3.12，使用 [OpenCV 4](https://formulae.brew.sh/formula/opencv@4) 和 [ONNX Runtime](https://formulae.brew.sh/formula/onnxruntime) 编译本机工具。首次安装需要联网，从 GitHub、PyPI 和 Hugging Face 下载依赖与模型。版本、模型摘要及许可见[抠像说明](../../scripts/a2-cutout/README.md)。安装完成后保留 cuttingfloor 源码及许可证。请保留这两个 Homebrew 库，供本机工具在运行时加载。

脚本用合成视频分别检查人物和商品模型。自检成功后，扩展位于 `~/Library/Application Support/Agent Plaza/cutout`。重新打开应用即可离线使用。商品抠像的内存峰值可接近 6 GiB，建议先用短片测试。若升级系统库后需要重装，请退出应用、移走原 `cutout` 目录，再执行安装命令。卸载扩展也只需在退出应用后移走该目录，门店和素材仍保留。

## 连接外部服务

首次启动使用空的服务配置。通过菜单栏打开用户私有的 `settings.json`，只修改其中的 `media` 对象，保存后重启。此文件含账号时必须仅当前用户可读写，不随应用包、门店快照或日志对外分发。独立连镜和经营资料服务可以分别配置，未使用的字段保留初始值。

- 碰卡出片使用 `media.lianjing` 的 `baseUrl`、`username` 和 `password`。例如已有站点的 API 根地址为 `https://video.example.org/api/v1`，填写站点普通用户凭据。若站点使用其他模型别名，再设置 `visionModel` 和 `videoModel`。生成服务端仍需独立的渠道授权。
- 经营诊断使用 `media.b1.hostUrl` 和 `token`，例如 `http://127.0.0.1:8766`。仅允许本机回环 HTTP 或 HTTPS。安装包不附带开发机的经营资料授权。
- 先在 Mac 新建门店，再按实际门店编号配置 `bindings.shops`。每个范围独占导出的 SQLite 文件和数据源。跨店配置使用 `bindings.groups`。不要以现有门店库作为导出目标。远端 Host 还需配置指向快照上传器的私有 Unix 套接字 `socket`，详见[快照同步](../../scripts/b1-host-policy/README.md)。
- 现场照片取证及地图近邻检查可通过 `visionPython`、`mapPython` 指向其本机解释器的绝对路径。[照片取证扩展](../../scripts/b1-field-photo/README.md)需要相应的 Python 插件，地图检查仅需 Python 标准库。到店评价的图片理解不依赖这两个解释器。

单店绑定的格式示例（键和路径均须替换为演示机实际值）

```json
{
  "shops": {
    "demo-shop-id": {
      "datasourceId": "demo-shop-source",
      "dataFile": "/Users/demo/Library/Application Support/Agent Plaza/b1-data/shop.sqlite"
    }
  },
  "groups": {}
}
```

## 构建及复核

构建脚本使用 Node 24 及项目锁定的 Playwright 浏览器，按[固定上游提交](../../third-party/openchatcut/README.md)准备 OpenChatCut。随包保留引擎源码、锁文件、许可证和 Remotion 许可说明。媒体脚本只读取构建机上的发行依赖和公开源码，不复制开发机的剪辑账户、作品和上传目录。

在项目根目录运行以下命令，可用已安装的程序生成一条合成色块视频和一份本地 PDF，检查锁、剪辑和报告导出。临时目录在测试结束后删除。

```sh
node --test scripts/macos/media.test.mjs
node scripts/macos/media-smoke.mjs "/Applications/Agent Plaza.app/Contents/Resources"
```
