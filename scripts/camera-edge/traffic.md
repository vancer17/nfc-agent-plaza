# 门店客流分析

工作台可通过[单镜客流标定](calibration.md)保存门线和区域草稿，预检并预约受控切换。以下本机工具仍用于安装和离线验收。

独立 Python 进程从 [P0 本机供帧接口](README.md)订阅已授权的原画幅 BGR24，每路独立跟踪，全店共享一个 CPU 检测器。分析端无需摄像头账号或再次解码。门线、区域和跨镜交接需单独核准。SQLite 保存匿名经营汇总和进度。[门店监控](monitor.md)通过私有套接字获取实测框和已提交的实时热度。[经营诊断](diagnosis.md)按授权读取汇总。[门店互联](sharing.md)只开放已批准门线的最近一个已结束窗口。

## 在不接摄像头的环境复跑

准备机和运行机均使用 Linux x86_64，主机 Python 3.12 或 3.13，支持 venv。系统需提供 GLib、GObject Introspection、Cairo、libGL、OpenCL 加载库等共享库。固定运行时随插件携带匹配的 libva、libva-drm 和 libdrm，避免宿主机旧版本导致 CPU 插件加载失败。Ubuntu 24.04 的软件包见 [CI 客流任务](../../.github/workflows/verify.yml)。视频回放测试还需 FFmpeg 和 iproute2。桌面标定使用主机的 python3-tk、本机 X11 和中文字体，自动化窗口测试需 xvfb 和 xauth。

仅准备机需要网络、curl 和使用 Docker 的权限。在 `scripts/camera-edge` 执行以下命令。准备脚本锁定 [Intel DL Streamer 镜像](traffic-models.sh)摘要，从只读、断网的容器提取 GStreamer、插件、Python 绑定、CPython 3.12 和 OpenVINO CPU 库，按[依赖锁](monitor-requirements.txt)下载 wheel。在临时目录用真实安装流程检查运行包、模型和 CPU 推理，全部成功后发布到新目录。

```bash
cd scripts/camera-edge
umask 077
lab=$(mktemp -d)
assets="$lab/assets"
bash traffic-models.sh "$assets" --test
```

日常安装省略 `--test`。可选 `--appearance` 只增加 [0288 FP32](https://github.com/openvinotoolkit/open_model_zoo/blob/master/models/intel/person-reidentification-retail-0288/model.yml) 交接模型。测试用 `--test` 同时准备 0288 和按摘要校验的公开实拍样图 `sample.png`。程序目录仅按参数复制模型，不安装样图。部署前应复核所用软件和权重的使用及分发条件。

将整个资源目录与对应源码带到离线环境。以下命令只在新目录组装测试程序，不发布系统单元，不使用 Docker 或采集设备。安装时再次校验运行包 SHA-256、锁定 wheel、模型摘要和真实 CPU 前向推理。断网或缺件时不会向其他来源补齐。

```bash
app="$lab/runtime"
bash traffic-runtime.sh "$app" "$assets" --appearance
py="$app/traffic-python.sh"
models="$app/models"
host="$app/venv/bin/python"
export MPLBACKEND=Agg OPENBLAS_NUM_THREADS=1 OMP_NUM_THREADS=1
unshare -Urn -- bash -ec 'ip link set lo up; exec "$1" -B -m unittest discover -s tests -p "test_traffic_*.py"' _ "$host"
unshare -Urn -- "$host" -B -m unittest tests.test_native tests.test_operations
xvfb-run -a "$host" -B -m unittest tests.calibration_xvfb
TRAFFIC_TEST_MODELS="$assets" unshare -Urn -- "$py" -B -m unittest tests.test_traffic_cli tests.test_traffic_detector tests.test_traffic_detector_contract tests.test_traffic_pipeline
unshare -Urn -- "$py" -B traffic_smoke.py "$models/yolox_s.xml"
```

`TRAFFIC_TEST_MODELS` 指向完整的测试资源目录。公开图检查真实插件在不同画幅的多人检测。`traffic_smoke.py` 使用独立回环网络和双路纯色原画幅输入，合成源与临时计划明确固定为每路 1 fps，适配低核数 CPU CI，实际加载相同正式模型并验证订阅、断流、恢复、有效秒数、空结果提交和计划结束退出。它不修改生产帧率，也不证明正式双路各 5 fps 的现场容量；真实编解码由采集回环和录像回放测试覆盖。上述功能检查均不能证明门店精度。若禁用用户命名空间，请使用 CI 中的非特权用户回环隔离方式。

## 全店统一检测器

正式服务、`check` 和 `replay` 通过 `traffic-python.sh` 运行，加载独立的 CPython 3.12、PyGObject 和 GStreamer。监控桥、桌面预览与标定仍用 `venv/bin/python`，采集服务环境保持独立。超出已核准采样规格、缺件或插件版本不匹配时拒绝相应输入或启动。

检测器限定官方 [YOLOX-S FP16 权重](https://huggingface.co/OpenVINO/yolox_s-fp16-ov/tree/705ebdde51846a8f4d04a0d5d263bad72423440e) 的 `yolox_s.xml` 和同目录 `yolox_s.bin`，通过固定 OpenVINO 2026.5.0 原生 CPU 运行时推理。启动按[模型清单](traffic/inference.py)核验名称、大小和 SHA-256。指定独立模型目录时，在子命令前传 `--model /绝对路径/yolox_s.xml`。不加载其他量化版本或自行改写模型元数据；离线安装及真实插件回归检查实际前向结果与量化版本告警。更换工件需更新机位分析修订，结束旧跟踪段并分开统计口径。

每路独立长订阅，保留最新一张待处理帧。按就绪事件处理，重复游标不重算，覆盖、断流和迟到分别记入质量项。每个有效样本只执行一次整帧检测。DL Streamer 2026.3.0 的 `gvadetect` 在 CPU 上以单请求、单流、六个推理线程运行，共享模型实例，执行 640×640 输入预处理、推理、解码及去重。按原画幅协商管线，将返回的原图矩形一次映射到 544×320 业务坐标。预览复用检测结果。

六线程是当前六物理核部署的固定资源档，不是置信度参数，也不代表独占六个核。采集、分析与监控共用父级 CPU 时间配额；两路高清各 5 fps 并同时播放的部署预算采用 600%，仍需核对实际帧龄、覆盖帧和节流，不能用单段离线吞吐代替持续容量验收。较低配额或其他宿主负载会减少可用吞吐，线程数和配额不能隐式降档后继续声称原规格达标。

预处理按模型元数据执行 RGB 转换、原强度归一化和 letterbox；模型输出的坐标和分数不在项目层重复解码。插件以 IoU 0.5 执行跨类别 NMS，随后仅交付 `person`。这不保证一个人只有一个框：低 IoU 的局部框可保留，高重叠的不同类别也可能互相抑制。真实插件合同回归验证这些边界以及阈值、颜色和坐标还原；它不代替遮挡、人群或衣物负样本的实拍精度验收。

### 单镜检测与跟踪

- 原图推理前遮蔽排除区，关联前再次过滤底边中心位于排除区的候选。预览和交接使用降采样后重新遮挡的图像。
- 各机位的连续采集段独立使用 trackers 2.7.1 的 ByteTrack。分数在 [0.10, 0.50) 的候选仅供续轨，起轨阈值为 0.50，连续两帧确认，按源 PTS 保留约一秒的关联记忆。空检测推进跟踪，推理失败、降档和过期按缺测处理。切代或时钟中断后重新建轨。
- 强、弱确认实测均可预览，弱观测使用虚线；人数只使用强实测，过线、区域、热度及交接还要求位置已核准。短缺测保留有界跟踪状态和区域会话，不补预测框、不积分缺测时长、不跨缺口推断过线。换源、授权或配置修订变化会结束跟踪段，相同数字跨段不代表同一人。具体状态、记忆窗口和位置核准配置见[追踪回放核查](tracking-review.md)。
- 高清主码流的源画幅、模型的 640×640 输入和业务坐标是不同层次。缩略预览不决定检测输入；核对远处或遮挡目标时，应在回放核查页检查对应的原画幅图像。视野不变的分辨率切换可核验归一化标定；裁切或视野变化需重新标定。
- [监控预览](monitor.md#标线与行人跟踪)还会按授权、隐私和媒体时钟过滤。展示号超过 999999 时隐藏。

按机位随每次检测更新计数，每分钟汇总一次。送检次数 `submitted` 包括未被接纳的请求。成功帧 `frames` 互斥分为无候选 `empty`、有候选但无确认观测 `unconfirmed_frames`、只有弱确认观测 `weak_only_frames` 和至少一条强确认观测 `visible_frames`。隐私排除区也可能使候选无法进入跟踪。缺测不算空帧，未确认不等于换号。

按框累计候选 `detections`、弱候选 `weak`、已确认观测 `confirmed` 和强观测 `visible`。预览另报展示框、异常或遮挡过滤和编号超限。这些计数不能推算独立顾客数或浏览器实际绘制次数。日志不记录个人编号、坐标、置信度或图像。

## 授权和标定

使用本账号独占的 0700 目录和 0600 普通文件。下面的时间仅供合成数据使用。实际部署时另行核实视频来源、用途、人员授权、分析范围和期限。`authorized` 是技术开关，不能替代这些核验。配置不接受地址、账户、密码或令牌。

```json
{
  "shop": "sample", "gateway": "local",
  "start": 1799999997, "end": 1800000013,
  "channels": [
    {"id":"door", "source_id":"camera-a", "revision":1, "authorized":true,
     "size":[1280,720], "fps":5},
    {"id":"area", "source_id":"camera-b", "revision":1, "authorized":true,
     "size":[1280,720], "fps":5}
  ]
}
```

- 计划以 UTC Unix 整秒表示。省略 `mode` 或设为 `"scheduled"` 时使用限时计划，`start` 和 `end` 均为必填，区间左闭右开，单次最多 31 天。缺少截止时间不会隐式开启长期模式。
- `id`、`source_id`、原画幅 `size` 和目标 `fps` 必须与采集配置及实际媒体一致。使用不同来源，避免重复计数。业务标识均以小写英文字母开头，允许小写字母、数字、短横线与下划线，最多 48 个字符。
- 首次写入为每路分配固定名称，例如「区域 A」。`label` 可选，改名不改变 `view-通道ID`、版本或默认统计能力。入口名称不自动赋予门线或关联关系。区域视野可能重叠，不能把人数直接相加为全店独立顾客数。
- `revision` 为递增整数。移动摄像头、更换物理设备或预置位时停止分析，重新核对画幅和标定，变更来源或修订。新修订的开始时间须晚于已入账的最后一秒。服务会校验设备别名和画幅，无法自动发现同名同分辨率设备的朝向变化。
- `exclude` 是遮蔽多边形列表，处理前先将其并集涂黑。未设置时整个画面均须已获准。各多边形使用原图归一化坐标，原点在左上角，末点不重复首点。按人体底边中心计量。
- `heatmap` 默认关闭。经确认后逐路设为 `true`，可用 `heat_exclude` 单独排除桌面等区域。该字段格式与 `exclude` 相同，仅影响热度。变更这两个热度字段时也需提高修订号。合并标定窗口导出的几何字段时保留热度配置。
- 在本机获准时段使用主机环境运行 `venv/bin/python -B -m traffic preview door`。依次选择有限门线两端、门外区和门内区，支持多个统计区与追加遮蔽。窗口只显示一帧，导出时在终端打印标定字段，核验后替换对应通道字段并更新计划生效时间。未保存原图。远程显示、源变化、撤权或过期都会拒绝或关闭预览。

以下字段可合并到单个通道的配置中。

```json
{
  "door": {
    "key":"main", "line":[[0.5,0.1],[0.5,0.9]],
    "outside":[[0,0],[0.48,0],[0.48,1],[0,1]],
    "inside":[[0.52,0],[1,0],[1,1],[0.52,1]]
  },
  "zones":[{"key":"shelf","polygon":[[0.6,0.2],[0.9,0.2],[0.9,0.8],[0.6,0.8]]}],
  "exclude":[[[0,0],[0.1,0],[0.1,0.2],[0,0.2]]]
}
```

## 长期运行

仅在门店已获得长期采集和分析授权后启用。保留通道原有的来源、遮挡、画幅、修订与逐项授权，在计划顶层显式设置 `"mode": "continuous"` 和实际生效时间 `start`，移除 `end`。以下例子只演示格式。

```json
{
  "shop": "sample", "gateway": "local",
  "mode": "continuous", "start": 1799999997,
  "channels": [
    {"id":"door", "source_id":"camera-a", "revision":1, "authorized":true,
     "size":[1280,720], "fps":5, "heatmap":true}
  ]
}
```

- 首次分析从服务实际启动时刻计量。已有进度时按已提交游标续算，跨日保持连续，停机和暂停时段按缺测处理。重启会清空单镜跟踪、跨镜候选及实时热度，旧画面不会补回。
- 配置目录与运行目录分开。配置目录包含 `traffic.json`、P0 的 `edge.json`、来源绑定和操作文件，运行目录承载共享维护锁和 Unix 套接字。监控预览仍需逐路准入，浏览器配对仍会到期。暂停某路分析保留该路普通预览，停用设备同时停止采集。P1 监听配置目录事件，推理后复核授权与来源修订，变化时丢弃在途结果并重新累积。换机或移动后仍须走标定和维护复核流程。
- 实时热度每五秒结算一次，仅展示最近五分钟的滚动结果。每路内存环最多 720 片，一小时后淘汰，不累计当日热度，不提供历史切换。暂停、换源或重启后重新积累。在线分析只将匿名经营汇总和进度写入 SQLite，历史热度表仅供独立离线对账。
- 计划文件删除、改写或替换，目录失去私有权限，或正常运行期间维护记录发生变化，都会停止当前服务。完成复核后由管理员显式启动。若只有系统校时导致墙钟跳变超过半秒，长期普通监控和分析会先断开，再等待时钟连续稳定两秒。回拨时还须追平先前的观测时间，复核原计划和维护记录后才重建会话。限时计划和独占取景不自动恢复。
- 长期计划下 `query` 和 `export` 默认查询最近一小时，可显式指定 `--start` 和 `--end`。顶层可选 `retention_days` 为 1 至 3650 的整数，省略时不清理。配置后仅逐批删除过期且已获接收端确认的完整经营统计桶。保留断点所在桶、所有待发修订和离线对账数据。未配置接收端时未确认数据持续增长，需要监控磁盘余量并安排归档。

离线演练设备管理可使用 `"$py" -B -m tests.test_traffic_monitor --continuous-fixture "$lab/edge"`。先以 0700 权限创建空目录 `$lab/edge`。演练的监控桥使用 `--runtime "$lab/edge" --config "$lab/edge/config/plan.json" --db "$lab/edge/traffic.sqlite" --allow-channel a --allow-channel b`，其余参数参考[门店监控](monitor.md)。合成来源只通过内存生成测试卡，不连接摄像头。两路独立候选文件为 `$lab/edge/config/a.candidate.json` 和 `b.candidate.json`，可配合临时的 `--manage --operate` 授权核对停启、暂停分析、移除和单次接入。

## 回放和验收

`synthetic`、`replay` 和本机验收接收端 `receive` 均使用有明确截止时间的限时计划。

把授权计划存到 `$lab/plan.json`。合成输入是按计划相对毫秒升序排列的 JSONL。首行示例为 `{"channel":"door","epoch":"first","seq":1,"ms":0,"boxes":[[50,20,120,240,0.95]]}`。每个框为分析画幅内的像素 xyxy 和置信度。`boxes: []` 表示有效空画面，缺测时省略该帧。新代次使用不同的 `epoch`，同代序号和时间严格递增。合成框绕过检测模型，走实际单镜跟踪和相同的统计链路。

```bash
"$py" -B -m traffic --config "$lab/plan.json" --db "$lab/run.sqlite" synthetic "$lab/boxes.jsonl" --audit "$lab/observed.jsonl"
"$py" -B -m traffic --config "$lab/plan.json" --db "$lab/run.sqlite" query
"$py" -B -m traffic --config "$lab/plan.json" --db "$lab/run.sqlite" export > "$lab/traffic.csv"
```

授权视频回放使用 `replay` 代替 `synthetic`，另选全新统计库。在同一私有目录准备本地单视频轨 H.264 或 H.265 MKV 和清单，例如 `{"clips":[{"channel":"door","source_id":"camera-a","file":"a.mkv","epoch":"first","first_utc":1799999997.0,"sha256":"此处填写文件实际 SHA256"}]}`。每路每次至多一个文件，按独立校时后的首帧 UTC 归并。分段文件独立回放，不按文件名、封装时刻或分段 PTS 续算。

```bash
"$py" -B -m traffic --config "$lab/plan.json" --model "$models/yolox_s.xml" --db "$lab/video.sqlite" replay "$lab/clips.json" --audit "$lab/video.jsonl"
"$py" -B -m traffic.validation "$lab/windows.json" "$lab/truth.json" "$lab/video.jsonl"
```

验收使用独立冻结的计划、人工真值和算法观察清单，均可为 JSON 数组或 .jsonl。`--audit` 仅供离线复核，在单独新文件写逐秒观测和事件，不进入 SQLite 或补传。核对后按授权删除。复验须使用未用于调参的独立场次。

| 清单 | 每行字段 | 解释 |
|---|---|---|
| 计划 | `key,kind,start,end,stratum` | 每个统计项独立计划。`kind` 为 view、door、zone 或 link，`stratum` 可省略，同项时段不可重叠 |
| 人数或门线采样 | `key,kind="sample",at,valid,count` | UTC 整秒，valid 为本秒有效时长，默认 1。人数取人秒除以有效时长，门线无需人数 |
| 事件 | `key,kind,at,seconds` | in、out、enter 等为事件 UTC 秒，visible、dwell 使用结束时间和真实秒差，截断为 left、right 或 both |
| 授权交接复核 | `key,kind="link",at,case,match` | `link.上游.下游` 按出发时刻对照。临时编号由 from/to、相对计划毫秒、同刻序号构成。未确认用 null。独立标注后核对同刻多人和端点对应关系，不能直接把算法结果作为真值 |

评分按 15 分钟桶计算计数 WAPE，同时按方向在 ±1 秒内一对一比较。时长匹配要求时间交并比至少 0.5。另列全计划与可比时间覆盖、误报、漏报、未知、评分分母和跨镜拒配。不从少量合成场景签发真实精度结论。

## 可选双机位交接

省略 `association` 即停用。仅支持同一门店、一对已验证且视野互斥的有向机位。以下示例是顶层字段的值，需按机位独立标定。

```json
{
  "from":"door","to":"area","verified":true,
  "exit":[0.8,0,1,1],"entry":[0,0,0.2,1],
  "travel_s":[0.5,4],"offset_s":[0,0],"uncertainty_s":[0.05,0.05]
}
```

`exit` 和 `entry` 为归一化矩形，需分别观察到朝出口移动及从入口进入的过程。`offset_s` 为加到两路交付时间上的偏差，`uncertainty_s` 为各自误差上界，均须用独立校时事件核实。通行时差含误差区间必须完全落入 `travel_s`。仅在有效窗内用 SciPy 一对一分配，允许空匹配。冲突、同分、断流、切代或降级保留未知。统计按出发计数，`ambiguous` 是 `unknown` 的子集。`arrivals_only` 单列。当前会话的汇总见服务日志及回放结果，跨镜结果不修改门线、人数或停留，不写入业务库。

另获外观分析授权并完成参数校准后，可在该对象中增加 `"appearance":{"authorized":true,"model":"/绝对路径/person-reidentification-retail-0288.xml","threshold":0.75,"margin":0.08}`。参数为格式示例。模型加载失败停用本轮关联。清晰片段至少两个有效样本才可比较，最多保留最近两秒内四个，每帧最多两次推理，每秒最多十次。单路活跃目标和待判定端点分别设上限，积压超时清空。外观向量仅在内存中短时使用，不建立长期身份、会员关系或跨店检索。无法据此认定实际下单、未付款或盗窃。

## 安装、运行和回滚

正式安装需以已安装 P0 的普通服务账号在采集停止的维护窗口执行。安装程序只写本用户程序目录和 systemd 单元，不启动服务。两项服务共享 `nfccamera.slice`。默认按 `min(20,70−其他业务整机 CPU P95) × 逻辑处理器数` 向下取整设置 CPUQuota 百分数；可用 `--cpu-quota 500` 显式申请 500%，即最多五个逻辑处理器的 CPU 时间。覆盖值须为不带 `%` 的正整数，不能超过 `(70−其他业务整机 CPU P95) × 逻辑处理器数` 向下取整后的剩余上限。例如 12 个逻辑处理器、其他业务峰值 P95 为 20% 时，上限为 600%，可以申请 500%；峰值为 50% 时上限仅为 240%，会拒绝 500%。该参数只分配运行资源，不改变采样或模型。无余量拒装，启动前核对内核实际配额。持续超载先暂停交接，再暂停普通区域及入口分析。以下峰值 50 仅为命令示例。

```bash
bash traffic-install.sh --offline "$assets" --peak-p95 50
cd "$HOME/.local/share/nfc-camera-traffic"
./traffic-python.sh -B -m traffic check
```

安装前使用[资源准备脚本](#在不接摄像头的环境复跑)生成并传入 `--offline DIR`。已获准使用交接模型时，准备和安装两端均指定 `--appearance`。配置为 `~/.config/nfc-camera-edge/traffic.json`，本地库默认为 `~/.local/state/nfc-camera-traffic/traffic.sqlite`。在 P0 已启动且分析已授权后使用 `systemctl --user start nfc-camera-traffic.service`。服务只在计划内消费，撤销或替换计划后停止，由管理员复核并重新启动。用 `journalctl --user -u nfc-camera-traffic.service` 查看本地概况，用 `venv/bin/python -B -m traffic query` 或 `export` 查看按 UTC 归桶的汇总。

5 fps 完整秒要求至少 4 个成功分析样本，10 fps 至少 8 个。逐秒仅累计相邻可信观测覆盖的时长，末次观测不向后外推。`supplied_seconds` 反映消费端确认的供帧秒，`valid_seconds` 反映有效分析时长。`status=missing` 时业务量为空，有效空画面则为零。`quality` 记录未消费序号、队列覆盖、失败、限流和缺测检查等次数，不能将检查次数直接当秒数。`query --start S --end E` 返回与查询相交的完整五分钟桶，不按比例拆桶。重启后只恢复游标并截断未完成片段。不同部署版本、视野或重叠区域不可直接累加。

补传只连本机 `127.0.0.1` 的验收接口 `POST /api/edge/v1/traffic/batches`。在同一计划下使用独立验收库和 0600 JSON 密钥文件，字段 `token` 为 24–128 位 URL 安全随机字符。接收端和发送端在不同终端运行。接收截止时间允许晚于观测截止时间，不扩大原观测范围。每次发送最多 30 批，每批最多 32 桶，未收到持久化签名确认的修订保留在队列，网络恢复后重新运行 `send`。同一修订内容变化会报冲突。

```bash
venv/bin/python -B -m traffic --db "$acceptance_db" receive --secret "$secret" --port 26671 --until "$deadline"
venv/bin/python -B -m traffic send --secret "$secret" --port 26671
```

单独停止分析用 `systemctl --user stop nfc-camera-traffic.service`。在仓库的 `scripts/camera-edge` 执行 `bash traffic-uninstall.sh` 只移除分析程序与单元，保留配置及本地数据库。采集仍运行时保留共享配额，待采集停止后重新执行卸载可清理父组。
