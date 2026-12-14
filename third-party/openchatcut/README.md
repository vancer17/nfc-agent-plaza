# OpenChatCut 剪辑引擎

A2 的可选剪辑台使用 OpenChatCut **v0.2.17**，提交 `72ddb3300cda4ed31cbd0bccbfc94fb29b8cffca`。项目存储、时间线命令、子序列、文字图层、转场、混音和 MP4 渲染使用该版本。A2 提供设备与素材授权、手机操作协议、版本控制和提示词规划。

上游源代码 [OpenChatCut v0.2.17](https://github.com/0xsline/OpenChatCut/tree/72ddb3300cda4ed31cbd0bccbfc94fb29b8cffca)。上游声明 AGPL-3.0-or-later，随附 [OpenChatCut LICENSE](LICENSE)。其渲染依赖 Remotion 4.0.509 有独立的 [Remotion LICENSE](REMOTION-LICENSE.md)。部署方应按实际组织和使用方式核对该版本的授权条款。

## Debian 运行环境

服务使用 Linux、Node.js 24.x、npm、`flock`（util-linux）、FFmpeg、ffprobe、带中文字体的 Chromium。引擎目录需包含完整的固定版本源码、锁文件安装的依赖和 Remotion 渲染资源。Next 运行目录需包含本仓库的 `scripts/a2-occ/`。新机器在部署阶段准备这些文件。

```sh
git clone https://github.com/0xsline/OpenChatCut.git "$HOME/openchatcut-a2"
git -C "$HOME/openchatcut-a2" checkout --detach 72ddb3300cda4ed31cbd0bccbfc94fb29b8cffca
cd "$HOME/openchatcut-a2"
ONNXRUNTIME_NODE_INSTALL=skip ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci
node cli/occ.mjs --help
```

`A2_OCC_HOME` 指向该检出的绝对路径，默认为服务账号的 `~/openchatcut-a2`。 `A2_OCC_CHROMIUM` 指向可执行的 Chromium，默认为 `/usr/bin/chromium`。服务账号需能执行 Node、Chromium、FFmpeg 和 ffprobe，并能读引擎及写自己的 A2 私有数据目录。计划模型的密钥由 Next 服务管理，剪辑子进程使用单独的环境变量白名单。

每个作品目录包含独立的 `store/`、`head.json`、Linux 进程锁和渲染缓存。OCC 从当前版本的原生项目文档读取时间线。新编辑先写完整的原生文档，再原子发布指针，最多保留 20 个撤销步骤。主序列文字轨在子序列画面上方，子序列处理转场；预览和下载均渲染相同版本。复制母版只复制这一版本及实际引用的媒体文件。备份应在持有该作品锁的情况下备份作品目录及配套 A2 业务数据。

`A2_OCC_INTEGRATION=1 npx vitest run src/server/a2/occ-engine.test.ts` 在独立临时目录生成本地视频，验证原生工程、并发、授权恢复、复制和 MP4 的跨切点字幕。
