# 门店摄像头边缘服务

服务面向 Linux x86_64，使用独立用户进程、go2rtc 和 PyAV 的 CPU 解码器，为同一台主机的分析程序提供最新视频帧。本组件不执行人员识别和跟踪，不写入经营诊断数据库，不在 Next.js 开放视频或管理接口。默认不连接任何设备，不采集音频，不录像。

可选的[门店客流分析服务](traffic.md)通过上述本机接口消费画面。它独立安装、独立授权，采集环境无需安装推理依赖。
工作台的[门店监控与现场取景](monitor.md)支持按需原帧率预览。P0 只向同账号的受控监控桥提供独立原画幅分支，浏览器只能接收按授权遮挡后的画面。查看权限、热度权限和安装任务需要单独签发。

[追踪回放核查](tracking-review.md)复用正式分析引擎，使用独立数据库检查同帧观测与业务事件。摄像头默认请求高清主码流，实际画幅以采集状态为准；配置与标定须对应同一来源和画幅。

## 安装与运行

使用独立的门店服务账号，准备 systemd 用户会话、cgroup v2、Python 3.12 或 3.13、venv、curl。用与业务软件相同的主机测试时，先记录营业高峰的 CPU 基线。脚本从 [go2rtc v1.10.0](https://github.com/AlexxIT/go2rtc/releases/tag/v1.10.0) 和 Python 包索引下载固定的 Linux x86_64 文件，核对 SHA-256 后使用。离线安装可将对应架构的两个 wheel 与名为 `go2rtc` 的发行程序置于同一独立目录，传给 `bash install.sh /绝对路径`。

从仓库根目录执行以下命令。首次安装生成 [edge.json 示例](example.json) 中的两个空通道，已有配置保留。安装脚本不启动服务。

```bash
cd scripts/camera-edge
bash install.sh
cd "$HOME/.local/share/nfc-camera-edge"
source venv/bin/activate
python -m camera_edge check
python -m camera_edge assess --seconds 60
systemctl --user start nfc-camera-edge.service
python -m camera_edge status
```

- **配置**　`~/.config/nfc-camera-edge/edge.json` 的 `channels` 每项包含唯一的通道 ID `id`、稳定的物理设备别名 `source_id`、`fps`（默认 5，范围 1 至 10）、入口优先标记 `entrance` 与录像开关 `archive`（均默认关闭）。两个 ID 以小写字母开头，后续限小写字母、数字、下划线和短横线，总长最多 48。多镜头可共用设备别名，通道 ID 分开。修改清单后重启服务。上限 64 项只限制配置大小，实际容量由现场验收决定。
- **授权**　按[米家、RTSP 和 ONVIF 绑定说明](sources.md)导入本机私有来源。绑定变化自动生效。本地设备注册不依赖米家昵称或 IP 作为通道 ID。账号级授权与采集分离，米家登录页只在用户按需启动的 `nfc-camera-authorize.service` 内运行。新会话仍可能依赖厂商网络。
- **地址恢复**　米家来源可在本机执行 `python -m camera_edge diagnose door`，对照授权清单和内核选路。自动换址默认关闭，启用条件、状态字段和规则差异见[米家地址核验与恢复](sources.md#米家地址核验与恢复)。已有连接正常供帧时，清单变更不会触发切流。
- **可选录像**　独立进程仅在同时登记专用卷和授权通道后启动，复用同一路压缩流。见[挂载校验、配额、封存和回放](archive.md)。卷不可用时不回写根分区。默认的验收消费者只保存计数和延迟分布。
- **启停**　执行 `systemctl --user restart nfc-camera-edge.service` 或 `systemctl --user stop nfc-camera-edge.service`。如需用户登录后自动启动，可单独执行 `systemctl --user enable nfc-camera-edge.service`。用户会话退出后是否常驻取决于主机的用户管理配置，需现场验证冷启动与挂载。
- **卸载与更新**　在仓库的 `scripts/camera-edge/` 执行 `bash uninstall.sh`，保留授权、配置、配额覆盖和已有录像。更新时重新安装并启动。完全下线前分别撤销本地绑定和厂商授权。自动换址不会新建绑定或恢复已撤销的授权。

## 帧交付、隔离与恢复

每个通道由一个子进程监督本路网关、执行软件解码。同一条分析流共享给多个消费者。网关关闭 Web 管理面，按照[上游回环认证行为](https://github.com/AlexxIT/go2rtc/blob/v1.10.0/internal/rtsp/README.md)使用随机端口和每代随机流名，授权信息通过匿名管道和内存文件传递。公开订阅点为 `$XDG_RUNTIME_DIR/nfc-camera-edge/edge.sock`，仅接受同一 Linux UID。该账号下的其他进程属于同一信任范围。应独立部署并限制可访问的网络和系统目录。

实时消费者使用 `sample_frames` 长连接。下例中的机位、来源和画幅须与本地授权计划一致。断开或切代将结束本次迭代，重连前重新核实计划。

```python
import asyncio
import os
from contextlib import aclosing
from pathlib import Path

from camera_edge import sample_frames


async def preview(runtime: Path) -> None:
    """按新帧事件检查授权输入的时序。

    :param runtime: P0 的私有运行目录。
    """
    async with aclosing(sample_frames(runtime, "door", "camera-a", (1280, 720))) as source:
        async for meta, pixels in source:
            print(meta["epoch"], meta["seq"], meta["pts"], meta["time_base"], len(pixels))


asyncio.run(preview(Path(os.environ["XDG_RUNTIME_DIR"]) / "nfc-camera-edge"))
```

- 每路保留最新采样，慢读者可用同一代内的序号差统计未消费帧。缺帧时段不能计作无人到店。默认输出逐行紧凑的 544×320 BGR24，不含音频。`detail=True` 订阅 864×480 同帧图，`native=True` 获取源画幅 BGR24。三者使用同一解码、代次与采样游标，独立于原帧率预览。
- 只关心机位状态时用 `camera_edge.status_updates(runtime)`。首次立即返回当前状态，后续只在上下线、来源代次、画幅、画面过期或配置变化时通知。单次诊断可用 `camera_edge.request_sample(runtime)` 读取健康快照，传入机位和上次游标可取一帧。无更新、通道错误、未连接或过期时单次帧请求返回 `ok=false` 和空字节。
- 元数据中的 `source_id, channel_id, epoch, seq` 组合标识单帧。视频时间取 `pts × time_base[0] / time_base[1]` 秒，`observed_utc` 为边缘机观测时刻。用 `recv_mono_ns` 到消费完成的差值衡量本机延迟，起点为本机解复用读到视频包的时刻，`ready_mono_ns` 为解码及预处理完成时间。
- `status` 的 `media` 给出实际编码、源宽高、按源 PTS 统计的 `input_fps`、视频负载比特率 `video_bps` 和最近关键帧间隔 `gop_seconds`。至少完成两秒统计窗口或两个有效关键帧后才有对应值。码率不含协议开销。主动降采样、预热拒收、过龄、切代、重启及快照次数单独计数。快照次数不等于订阅者已处理数。
- `unbound` 为未绑定，`invalid`、`duplicate` 需修正私有来源。连接后等待可解码关键帧和连续呈现时间，再从 `warmup` 进入 `online`。首次取帧超时、格式变化、时间跳变、损坏、网关或工作进程退出触发本路重连。超过 3 秒无有效帧标记停滞，恢复时切代，持续 10 秒无帧则重启。重试有随机退避，最长 30 秒。订阅者必须在 `epoch` 改变时清理旧轨迹。
- `auth_required` 表示明确的授权拒绝，需重新授权和替换来源。`upstream_udp_timeout` 表示上游 UDP 等待超时，先核实相机 IP、局域网路由、设备隔离与网络出口。其他上游媒体错误可能只报告 `media_error`。服务保留健康连接，单路错误不重启其他通道。调试使用 `journalctl --user -u nfc-camera-edge.service`，不启用上游原始日志。

## 资源与容量

安装时默认将本服务所有进程的 CPU 总时间限制在整机的 20%，通过 `~/.config/systemd/user/nfc-camera-edge.service.d/20-budget.conf` 生效。systemd 的 100% 表示一个逻辑处理器的 CPU 时间。例如 12 线程主机的初始上限为 240%。`assess` 以 1 秒为间隔取整机 CPU 使用率 P95，另留整机 30% 余量。按实测业务高峰调低 `CPUQuota` 后执行 `systemctl --user daemon-reload` 并重启服务。预算为零时不要启动采集。首次测量应在未运行视觉服务且业务负载有代表性时进行。

`reference_detection_limits` 只对已标定的 12 线程 i5-12490F 给出轻量行人检测的容量参考，按总预算的 80% 和单请求忙碌时间的 70% 取较小值。标定来自 H.265 合成流、OpenVINO CPU 双线程单请求和 544×320 的 person-detection-retail-0013，未计入跟踪及真实收银竞争。实际运行时不会装载模型。其他主机返回 `requires_calibration=true`，逐路增加真实输入验证，避免按核数线性外推。

服务每五秒观察整机 CPU 与通道帧龄。连续三十秒 CPU 超过 75% 或任一路帧龄 P95 超过 500 ms 时先降低普通区域采样频率，继续过载才降低入口频率。连续五分钟 CPU 低于 60% 且每路帧龄 P95 低于 300 ms 时恢复一档。最低每秒一帧。降档不会消除上游帧间解码成本，持续高压时应使用摄像头原生辅码流或减少通道。`service_usage` 仅在本专用 systemd cgroup 可读时提供等效 CPU 核数、限速周期及内存占用。建议对照业务软件 P95 响应时间，增长超过 10% 时降档复测。

## 验收

在服务之外运行观察程序，启动前用 `status` 确认选定通道已进入稳态。实际运行验收时使用相同版本、配置和共同时间窗口。

```bash
python -m camera_edge observe --channel door --seconds 1800
python -m camera_edge observe --channel area --seconds 1800
python -m camera_edge observe --seconds 7200
python -m camera_edge observe --seconds 259200 --progress-every 60
```

`--progress-every 60` 每分钟向标准错误写一行累计 JSON，含已结算秒数、计划时长、单路和共同统计。标准输出只写最终报告。写端长时间阻塞可能跳过中间快照，最终累计数据继续计量。

观察程序以独立单调时间轴计数，主服务停机和机器挂起均保留在分母内。每个计划秒至少取得目标 80% 的新帧，不跨代、不降档，单帧接收至交付不超过一秒。单路及共同可用率至少 99.5%，最长连续缺口不超过 60 秒，单路交付 P95 不超过 500 ms。失败返回非零码。短窗通过不代表完成连续 72 小时验证。还需核对机位、固件、实际码流、米家 App 并发预览、冷启动、网络恢复、单路故障隔离及收银性能，按具体型号和配置记录结果。

在仓库的 `scripts/camera-edge/` 运行离线测试。依赖 Linux 用户及网络命名空间、iproute2、acl 和含 libx264、libx265 的 FFmpeg。仅下载运行时需要网络，不读取真实授权。回环脚本同时验证两路编码、颜色标记、恢复切代、慢订阅、撤销、重新绑定和工作进程异常退出。给 `smoke.py` 增加 `--dual-hevc` 可切换到两路 H.265。`recovery_smoke.py` 以合成清单、网络检查结果和 RTSP 色卡替代真实米家设备，验证换址失败回退、有效帧后提交、撤销及对照路连续供帧。

```bash
TEST_RUNTIME="$(mktemp -d)/runtime"
bash bootstrap.sh "$TEST_RUNTIME"
unshare -Urn -- bash -ec '
  ip link set lo up
  "$1/bin/python" -B -m unittest discover -s tests
  "$1/bin/python" -B smoke.py "$1/bin/go2rtc"
  "$1/bin/python" -B recovery_smoke.py "$1/bin/go2rtc"
' _ "$TEST_RUNTIME"
```
