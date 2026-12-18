# P2-R0-M5 单关系自动恢复

双方在一次已确认的 M2 关系内，以短时 MQTT 恢复 M4 控制通道。只在新通道上做一次固定的合成查询，验证完成后保持双向心跳。恢复不会重放旧业务、恢复观看或启动媒体。

## 何时尝试

从本端识别失联的时刻开始计时。双方分别选档，参加按北京时间 UTC+8 对齐的公共窗口。故障年龄、退避和截止时间使用单调时钟。

| 本端已失联 | 监听安排 |
| --- | --- |
| 首 60 秒 | 立即连接并持续监听。接触成功后进入协商 |
| 1 至 5 分钟 | 每分钟 |
| 5 至 30 分钟 | 每 5 分钟 |
| 30 分钟至 24 小时 | 每 15 分钟 |
| 满 24 小时 | 每小时 |

- 设本地分钟编号为 `floor(Unix秒 / 60) + 480`。周期为 d 分钟时，分钟编号能被 d 整除才参加。双方按同一随机关系标签的十六进制值模 30 选取起始秒，窗口持续 30 秒。跨档不提前关闭已经开启的窗口。
- 失联期间向本端试验进程发送 `SIGUSR1` 可立即申请 30 秒监听，保留原有公共窗口，不重置失联年龄。人工操作不能唤醒远端。若需双方立即尝试，应在两端分别触发。已健康的连接忽略此信号。
- 对端处于最慢档时，可能接近一小时才有共同窗口。网络故障、校时异常、授权失效或错过窗口时没有保证恢复的时限。时钟异常会发出 `recovery_clock`。本试验在 Linux x86_64 glibc 环境通过 `ntp_gettimex` 只读检查系统校时，不依赖隔离网络中不可见的宿主 D-Bus。未知或未同步时暂停拨号。时钟跳变会触发重新检查，原签名时效和请求截止时间不变。

## 连接生命周期

1. 原 M3 关系锁覆盖整个恢复进程。每次拨号重新检查设备身份、签名清单、关系、授权版本和有效期。相同成员的更新清单可续用，签发根固定，旧清单不可回退。拒绝后需解决授权问题。不会通过重试修改账号或扩大 ACL。
2. 每轮只打开一个 MQTT 会话并精确订阅。按稳定节点 ID 选出唯一的 Offer 端，独立于查询方向。发起者每约 2 秒重新签名发送同一轮问候。首次收到无订阅者回执时提前至约 400 毫秒后重试一次。对端上线后双方验证新的随机挑战。接触成功后允许使用独立的 SDP、ICE、DTLS、READY 等阶段超时。
3. 完成直连确认后保留 3 秒短暂信令窗口，再验证 MQTT 已释放。此后通过 M4 通道独立核对心跳与合成摘要。地址集合变化、实际路径异常、对端关闭或心跳失联时，先取消旧读写任务并关闭旧连接，再开始下一轮。控制心跳、数据帧约束见 [M4 说明](control.md)。
4. 可恢复故障采用 1、2、4、8、12 秒的有限退避，最长 12 秒，遇到窗口结束则休眠。每个进程最多 64 次连接尝试。直接取消、身份或证书无效、明确鉴权拒绝都不会无限重试。试验有进程级时间预算，外部脚本另设硬超时。阻塞中的系统调用和资源回收可能使实际退出晚于逻辑截止。
5. 进程重启会从可信启动的首分钟重新尝试。只保留配对与授权账本，不复用旧的在线连接、ICE 凭据和消息序号。测试目录仅包含本轮故障注入所需的临时状态。临时标记不会承担信令交接，试验结束即删除。

## 运行

沿用 [M3 的依赖与试验身份](direct.md)，在本目录由普通用户执行。先用签发端生成并分发仍有效的 M2 清单。清单本身只有 24 小时有效期，小时档需要有效续期或受控仿真。试验不会替你延长授权。

```bash
./isolated.sh 90 -m unittest discover -s tests/direct -v
./isolated.sh 90 -m unittest discover -s tests/mqtt -v
PYTHONPATH="$PWD/src:$PWD/tests/mqtt" "$PYTHON" -B -c \
  'import json, test_rendezvous; print(json.dumps(test_rendezvous.matrix()))'
```

既有 M2 关系可在本地分别运行以下有时限的试验。两端采用相同模式，使用各自的身份和签发公钥。启动时不建立新授权。

```bash
"$PYTHON" -B -m plaza_mqtt direct run --recover --recover-limit 165 \
  --side "$SIDE" --reference "$REFERENCE" --ca "$CA" \
  --issuer "$PIN" --status "$STATUS" "$DEVICE"
```

`--recover-limit` 默认为 165 秒，可选 1–7200 秒。独立运行以本端为准，较早退出的一侧可能导致另一侧在剩余时间内再次尝试。双端验收使用下面脚本，在最后指定的一轮共同结束。`--rounds`、`--probe-dir` 和 `--outage-age` 仅供脚本的临时关系使用。`--outage-age` 只设定本次模拟的初始故障年龄，不改主机时钟。恢复模式与 `--manual`、`--control`、视频和撤权试验开关互斥。

### 本地故障注入

用独立的本地 Mosquitto 试验实例和对应的本地设备身份，端口为 28883、28084。脚本在隔离网络中创建 veth，关闭默认路由，只转接到这两个固定回环端口。

```bash
local_args=(--ca "$LOCAL_CA" --issuer "$LOCAL_PIN" --status "$LOCAL_STATUS")
local_nodes=("$LOCAL_A" "$LOCAL_B")
for scenario in restart renumber; do
  tests/m5_netns.sh --scenario "$scenario" --faults 10 "${local_args[@]}" "${local_nodes[@]}"
done
tests/m5_netns.sh --scenario oneway --faults 2 "${local_args[@]}" "${local_nodes[@]}"
tests/m5_netns.sh --scenario delayed "${local_args[@]}" "${local_nodes[@]}"
tests/m5_netns.sh --scenario window "${local_args[@]}" "${local_nodes[@]}"
tests/m5_netns.sh --scenario mixed --recover-limit 900 "${local_args[@]}" "${local_nodes[@]}"
```

- `restart` 在双端完成合成查询后杀掉两个试验进程，复用合法配对并重新启动。只测试端点进程重启。
- `renumber` 更换两端隔离网卡的实际 IPv6 地址。端点自主识别变化。
- `oneway` 仅在 B 的隔离网络丢弃来自 A 的 UDP，记录丢包数，至少一侧识别失联后解除。命名空间退出时回收规则。
- `delayed` 将 A 推迟 12 秒上线。`window` 使用 60 秒和 90 秒初始故障年龄。`mixed` 使用 360 秒和 1900 秒，实际等待 5 分钟档和 15 分钟档的共同窗口。建议在下一刻钟前几分钟启动，留足协商时间。脚本时间预算不足时会明确失败。

### 办公网与手机 LTE

按 [Android 网络说明](android/README.md) 准备独立 USB 移动网络出口及有线网，使用杭州试验账号和云端对应的 CA、公钥与清单。无需更改 ACL。手机只提供网络出口。

```bash
tests/m5_field.sh --lan "$PARENT" --usb "$IFACE" --faults 10 \
  --ca "$CA" --issuer "$D/issuer/issuer.pub" --status "$RUN/status.bin" "$D/A" "$D/B"
```

两个脚本均输出脱敏 JSONL。验收要求每轮两端握手摘要的脱敏标识一致、不同轮次不重复，只有固定角色发送 Offer，MQTT 已释放、无视频轨道，B 收到值 12。回执缺失、重复或任何一端失败均返回非零。跨主机不能直接比较单调时钟，这里的故障分段计时仅适用于同一开发机的两个网络命名空间。
