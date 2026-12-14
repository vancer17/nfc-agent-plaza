# A2 私有视频背景替换

剪辑台将选定镜头的源入点、帧数、保留主体类型和背景交给本机作业。成功后得到一份私有 H.264 视频素材，源入点为 0，按原剪辑区间在 OpenChatCut 工程里替换。人物使用 MODNet，商品使用 BiRefNet lite。FFmpeg 从原视频逐帧读取画面并合成，裁取同一段原声编码为 AAC。无声素材输出无声视频。

## 对应源码和模型

| 项目 | 固定版本 | 来源与许可 |
| --- | --- | --- |
| cuttingfloor | v0.87.1，提交 `118f2a35b3f7a9360c02d943448b9f0d01db4e06` | 独立调用原始 `tools/vision/vision.cpp` 的 `matte` 和 `tools/vision/segment.cpp`。源码项目标注 AGPL-3.0-only，见[固定版本](https://github.com/Mvp2o-ai/cuttingfloor/tree/118f2a35b3f7a9360c02d943448b9f0d01db4e06)与[许可全文](https://github.com/Mvp2o-ai/cuttingfloor/blob/118f2a35b3f7a9360c02d943448b9f0d01db4e06/LICENSE)。 |
| MODNet | ONNX 镜像修订 `fa2fa546052fba4c08921230a26cc69a333fca12` | Apache-2.0。按原作者工具固定横、竖、方三个输入尺寸。[模型卡](https://huggingface.co/Xenova/modnet) |
| BiRefNet lite | ONNX 镜像修订 `de15b22ba131738a16dff04aab8bdf8dc32e3ac1` | MIT。输入为 1024 × 1024，识别画面显著前景。[模型卡](https://huggingface.co/onnx-community/BiRefNet_lite-ONNX) |

安装脚本校验两份下载权重的 SHA-256，保留对应源码及许可证。交付编译好的上游程序时，应同步对应的源码、许可和构建说明。调用端通过像素管道与原生程序通信。

## 在 Debian 准备运行时

已验证 Debian 13 的 FFmpeg 7.1.6、OpenCV 4.10.0、ONNX Runtime 1.21.0 和 Python ONNX 1.17.0。安装包需要系统管理员权限，模型和可执行程序应由运行 Next 服务的账号安装。

```bash
sudo apt-get install ffmpeg curl git g++ pkg-config python3-onnx libopencv-dev libonnxruntime-dev
bash scripts/a2-cutout/install.sh
```

默认目录为 `~/.local/share/a2-cutout`，可为安装脚本和 Next 进程同时设置 `A2_CUTOUT_RUNTIME` 指向其他私有目录。部署时保留仓库的 `scripts/a2-cutout/render.py`。运行时仅访问本地模型与本人或本店授权素材。首次下载与编译后不涉及付费服务。模型与可执行程序约占 313 MiB，上游源码及系统库另计。

## 作业、存储和权限

- `POST /api/a2/cutout` 接受 `cardId`、`sourceAssetId`、`startFrame`、`durationFrames`、`subject` 和 `background`。时间基为 30fps；`subject` 为 `people` 或 `product`。
- `background` 是 `{kind,value}`。当 `kind=merchant` 时，服务器逐次验证门店素材的 A2 使用权限。当 `kind=asset` 时，只接受本人图片或本卡启用的样片图片。纯色使用 `kind=color` 和六位 `#RRGGBB`。接口仅接受素材标识和颜色值。
- 作业以 202 返回 `{job:{id,status}}`。前端以约 2 秒间隔请求 `GET /api/a2/cutout?id=作业ID`，状态为 `queued`、`running`、`succeeded`、`failed`。成功后 `job.asset` 是可直接加入本人素材库的素材；失败消息在 `job.error`。相同参数的在途提交会返回已有任务。
- SQLite 租约在同一 A2 资料库内全局串行处理，超时或进程重启后回收。队列每个内容归属范围最多 2 个在途作业，整库最多 20 个。任务受四个 CPU 核和低优先级限制。商品运行时峰值可接近 6 GiB，部署时还需预留站点、FFmpeg 和系统内存。
- 顾客通过匿名会话读取进度和成果，经营内容按工作台经营范围读取。原片保持可读，派生文件受同一 40 项 / 200 MiB 配额及访问规则约束。前台页面关闭后，Node 服务的后台作业仍可继续处理。

## 隔离验证

用专门的测试门店、获授权的短片和背景图分别检查人物、商品和纯色背景。按源片段的入点和帧数核对输出尺寸、时长与音轨，检查重复提交是否归并、其他匿名会话是否无法读取任务和素材。请在仓库外保存验收视频与截图。

人物逐帧计算遮罩。商品遮罩每秒推理 6 次，插值复原 30 fps 遮罩。商品模型自动识别画面中最突出的主体，手、筷子、桌沿或运动模糊可能影响边缘。替换前应检查主体、背景透视和接触阴影。可靠前景持续不足时，需更换主体类型或时间区间重试。

在剪辑台核对自动替换、保存、撤销、重做和导出。明确要求“只预览”时，工程应保留原版本，点击「将结果用于原片段」后才应用修改。
