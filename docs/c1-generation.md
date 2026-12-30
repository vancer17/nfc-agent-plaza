# 内容工作台的附加生成

普通剪辑、叠化、擦除、镜头缩放、字幕动效和复用已生成素材都不触发附加生成。商户需要新素材时，FireRed 的 `propose_media` 工具一次只为一项生成报价。它不能发起付费请求，也不接收密钥、下载地址或金额。工作进程在授权生效后、再次启动创作助手前执行生成，产物可以先作为独立候选交付。试听不增加版本，使用时复用已有文件。

## 百炼北京站

生成请求使用工作进程的 `C1_MODEL_API_KEY` 和北京站原生接口。需要该密钥可用且有对应模型权限。仅配置兼容 OpenAI 的代理地址不能开通这些能力。价格按[百炼北京站公开计费表](https://help.aliyun.com/zh/model-studio/model-pricing)计算，实际账单由供应商结算。下表为附加生成部分，不含对话、视觉理解等工作台原有调用。

| 操作 | 模型与调用约束 | 单次报价 |
| --- | --- | --- |
| [概念插图或装饰贴纸](https://help.aliyun.com/zh/model-studio/text-to-image-v2-api-reference) | `wan2.6-t2i`，每次明确指定一张，关闭提示词扩写，保留 AI 标识 | 0.20 元 |
| [生成过渡镜头](https://help.aliyun.com/zh/model-studio/legacy-image-to-video-by-first-and-last-frame-api-reference) | `wan2.2-kf2v-flash`，固定 720P、5 秒、单条，关闭提示词扩写，保留 AI 标识 | 0.20 元/秒，共 1.00 元 |
| [画外音](https://help.aliyun.com/zh/model-studio/qwen-tts-api) | `qwen3-tts-flash`，选用[预设音色](https://help.aliyun.com/zh/model-studio/qwen-tts-voice-list)，每次最多 600 个输入字符 | 0.80 元/万计费字符，保守按每个输入字符折算两计费字符，向上取整到分，至多 0.10 元 |
| [原创纯音乐](https://help.aliyun.com/zh/model-studio/happyshrimp-music-generation-api-reference) | `happyshrimp-2.0`，仅文字，单首，保留生成标识，不提供参考音频 | 0.20 元 |
| [短音频转写](https://help.aliyun.com/zh/model-studio/non-realtime-speech-recognition-user-guide) | `fun-asr-flash-2026-06-15`，仅发送本版最多 5 分钟的音频，另有本地识别选装包 | 0.00022 元/秒，确认金额向上取整到分 |
| [讲话分离](https://help.aliyun.com/zh/model-studio/qwen-audio-asr-captioner-http-api) | `qwen-audio-3.1-captioner`，只发选择区间的单声道音频，检查分轨映射后先试听，可能损失现场声 | 每百万 Token 输入 0.8 元、输出 2.7 元 |
| [场景音效](https://help.aliyun.com/zh/model-studio/audio-generation) | `qwen-audio-3.1-tts-next`，仅文字，先试听 | 每百万 Token 输入 6 元、输出 12 元 |
| [透明装饰与改图](https://help.aliyun.com/zh/model-studio/qwen-image-generation-and-editing-api-reference) | `qwen-image-3.5`，1K 输出一张，至多一张参考图 | 0.08 元，有输入图加 0.05 元 |
| [选区改画](https://help.aliyun.com/zh/model-studio/wan-video-editing-api-reference) | `wan2.7-videoedit`，仅发 2 到 10 秒静音片段，720P，丢弃返回的声音，在本机恢复原声 | 输入与输出分别按 0.60 元/秒估算 |

调整模型、输出数量、分辨率或价格时，需同步更新 `scripts/c1-storyline/generation.py` 的报价与请求约束。报价与执行参数不符会在调用前中止。

## 北京业务空间与本机配置

工作进程的私有配置文件中可设置 `C1_BAILIAN_WORKSPACE_ID`。工作进程在后台定期[查询推理权限](https://help.aliyun.com/zh/model-studio/list-model-permissions)，按已授权的确切型号展示新增能力。网络中断、限流或上游暂不可用时，每页只读查询最多再试两次。明确拒绝、响应格式错误或重试后仍失败时隐藏相关入口，继续使用本机编辑和原有通用域名。配置密钥、业务空间和模型授权互相独立。

[默认业务空间](https://help.aliyun.com/zh/model-studio/permission-management-overview)可能返回空授权清单。请在控制台核对北京地域的服务开通状态、模型调用授权和密钥范围。仅对核实过的默认空间，在工作进程私有配置中设置 `C1_BAILIAN_DEFAULT_MODELS=llm-example:happyshrimp-2.0`，将示例 ID 替换为实际业务空间 ID，多个型号用逗号分隔。空间不匹配、通配符和查询异常不会启用补充名单。服务停用或密钥范围变更后请同步更新配置并重启工作进程。模型目录和限流数据都不能证明有调用权限。实际调用仍由百炼鉴权，并遵守工作台原有的报价和确认流程。

新增能力分别按下表核对。若提交时百炼明确返回未开通或拒绝访问，工作台会给出相应提示，并在下次刷新前暂停该型号入口。刷新只发起只读查询，不能证明真实生成一定成功。

| 工作台用途 | 北京业务空间型号 | 额外依赖 |
| --- | --- | --- |
| 原创配乐 | `happyshrimp-2.0` | 无 |
| 场景音效 | `qwen-audio-3.1-tts-next` | 无 |
| 透明图层、参考图改画 | `qwen-image-3.5` | 无 |
| 云端口播转写 | `fun-asr-flash-2026-06-15` | 无 |
| 讲话分离 | `qwen-audio-3.1-captioner` | 私有 OSS、SDK |
| 视频选区改画 | `wan2.7-videoedit` | 私有 OSS、SDK |

讲话分离和选区改画还需要北京地域私有 OSS。在在线安装或离线打包和安装两个步骤均设置 `C1_INSTALL_OSS=1` 选装锁定的 OSS SDK。配置 `C1_AUDIO_OSS_BUCKET`、`C1_AUDIO_OSS_ID`、`C1_AUDIO_OSS_SECRET`，只授予指定桶 `c1-temporary/` 前缀的读取、写入和删除权限。只向服务提供一小时的单对象读取链接，终态尝试删除。为该前缀配置短生命周期，在断电、用户停止或网络异常后兜底。无需给门店开放入站端口。

`C1_GENERATION_BUDGET_FEN` 默认零。只有商户直接选择生成一首音乐且剩余额度足够时可自动批准该用途。所有对话报价、按量项目、云端转写和原始媒体外发均另行确认。按量报价列出单价，不承诺固定总价，确认后保守占用当前窗口的自动额度。工作进程按可获得的计量数据记入 `c1_usage`，十亿分之一元为单位，估算不替代实际账单。

## 授权和异常

- 服务端在同一内容账号下按滚动 24 小时累计已批准或已消费的报价。未指定生成用途、未配置自动额度或额度不足时必须由用户确认。助手自行选择的类型不能代替商户授权。确认前可放弃，用户在对话里说“同意”无法代替确认操作。
- 一次授权只允许一次生成请求。任务拒绝、超时、停止、下载失败或成片渲染失败均不会重新提交。已发出的请求可能已计费，状态不明时先核对百炼账单。异步任务只查询原任务的状态。
- 配乐、过渡镜头等异步生成收到任务号后，查询超时、任务状态未知或下载中断时可继续查询原任务。已过期的任务不保证恢复。仅当供应商明确返回同一任务号的 `FAILED` 或 `CANCELED` 时，工作台会关闭该任务在所有轮次的查询入口，保留任务号和授权费用记录。重新生成需发起新请求并按原规则核对额度。
- 生成结果只通过 HTTPS 从已核实的北京站结果桶 `dashscope-result-bj.oss-cn-beijing.aliyuncs.com` 和加速域名 `dashscope-a717.oss-accelerate.aliyuncs.com` 下载，旧配音回执中的 HTTP 链接会先升级为 HTTPS。每个文件最多 64 MiB，拒绝重定向、显式端口和带用户信息的地址。下载不携带百炼密钥或 Cookie，签名链接不写入回执和日志。
- 生成完成后，素材独立保存在作品下，后续剪辑失败或停止时可直接预览、下载或复用。已核验的完整本地素材优先于任务状态。百炼专属域名异步任务遇到网络中断、限流或服务暂不可用时，自动按原任务号再查至多两次。重启后核对本机回执并恢复运行中尚待取回的任务，保留原有查询期限。用户主动停止的任务须手动继续，已进入剪辑的任务不会重放创作模型。缺少完整文件和任务号时不会猜测状态或自动下单。删除作品会清理回执和文件。
- 纯文生图和配音只发送相应提示或口播稿。参考图改画和选区改画会另行标明发送的原件和范围，只提供可预览的候选。生成过渡时，额外发送前段最后一帧和后段第一帧。指定镜头范围时从对应的原片时间取帧。报价绑定素材编号，执行前再次检查本次选择范围。未显式指定时仅使用服务端为当前会话提供的授权素材。
- 允许概念图、抽象贴纸和衔接效果，不能把生成内容当作门店、商品或服务效果的实拍证明。提示和水印只能减少误解，发布前请预览检查。贴纸通过去除与边缘连通的近白背景得到透明 PNG，复杂背景可能仍有残留。

## 与 FireRed 的接口

沿用已固定版本的节点注册、转场画面对齐和编码、时间线与渲染流程。原生转场和配音节点会按镜头分组生成，配音还有供应商回退逻辑，不能直接满足百炼单次授权。C1 单独完成生成，再将素材交给同一个工程渲染。选择过渡镜头时只解码衔接点附近的画面，避免缓存整条原片。

`~/.local/share/c1-storyline/.venv/bin/python scripts/c1-storyline/test_generation.py` 使用本地合成素材、真实 MCP 工具及模拟百炼响应，验证授权、计费参数、异常处理和媒体交付。该测试不付费，不验证线上模型权限、生成质量或实际结算。
