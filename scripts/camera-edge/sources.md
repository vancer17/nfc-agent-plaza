# 本机摄像头授权与绑定

以运行边缘服务的 Linux 账号执行。依赖、网关路径及通道定义见[边缘服务说明](README.md)。以下使用 [example.json](example.json) 的 `door`、`area` 两个通道。把私有文件放在系统盘本账号独占目录内，目录权限 0700、文件权限 0600。不要把账号、授权文件、完整取流地址或真实设备清单放入仓库、聊天、命令行参数、共享工作台或可移动介质。

## 米家所有者登录

网关使用 [go2rtc v1.10.0 Xiaomi](https://github.com/AlexxIT/go2rtc/blob/v1.10.0/internal/xiaomi/README.md)。运行时摄像头与边缘机须位于同一可达局域网，首次登录和新建流需要联网。具体型号、固件、镜头及同时预览能力须分别验证，可参考[上游兼容清单](https://github.com/AlexxIT/go2rtc/blob/v1.10.0/internal/xiaomi/DEVICES.md)。此处使用上游发行版，不包含额外的设备补丁。

1. 确认本人拥有目标相机和登录账号，在米家中为现场两台设备分别设置唯一名称。此流程不支持共享设备代授权。上游列表没有可靠的所有权字段，`--owner-confirmed` 表示操作者已核实权属。请勿为不确定的设备确认。
2. 在本机私有终端启动独立的临时授权进程。服务的日常取流进程与该页面分离。

```bash
umask 077
cd "$HOME/.local/share/nfc-camera-edge"
source venv/bin/activate
OWNER="$HOME/.config/nfc-camera-edge/owner"
systemctl --user start nfc-camera-authorize.service
```

若在开发目录直接运行，请激活对应虚拟环境，改用 `python -m camera_edge.owner start --gateway /absolute/path/to/go2rtc --directory "$OWNER"` 在前台运行，导入时另开同账号终端。两种方式只选一种。

3. 仅在同机浏览器打开 [go2rtc 授权页](http://127.0.0.1:31984/add.html#xiaomi)。浏览器的首个登录框使用本机网关账号 `owner` 和本机文件 `$HOME/.config/nfc-camera-edge/owner/password` 中的随机密码。在私有终端或本机编辑器内读取，勿保存到浏览器共享密码库。进入后点击 **Xiaomi**，在展开的表单里自行登录米家，并按提示完成图形验证码或二次验证。等页面提示成功，保持授权进程运行。无需点击加载全部设备，也无需编辑授权 YAML。
4. 在同账号已激活虚拟环境的终端运行导入命令。示例地区为中国大陆，需与米家实际地区一致。每条命令只生成一个候选文件。网关会请求该地区的相机清单，导入程序只取名称唯一匹配、账号和地区均符合的记录，不打印或留存其他设备。

```bash
umask 077
OWNER="$HOME/.config/nfc-camera-edge/owner"
python -m camera_edge.owner import --directory "$OWNER" --name '测试-01' \
  --region cn --owner-confirmed --output "$OWNER/door.json"
python -m camera_edge.owner import --directory "$OWNER" --name '测试-02' \
  --region cn --owner-confirmed --output "$OWNER/area.json"
```

5. 在本地核对物理机位及授权范围，再按下文绑定。使用 `systemctl --user stop nfc-camera-authorize.service` 停止授权页，前台启动时使用 Ctrl+C。用户单元运行两小时后也会自动停止，运行中的边缘服务不需要该页面。关闭浏览器的授权会话。程序保留私有目录内的授权，使用同一目录再次启动时只接受本工具原始模板及网关追加的单账号段。不同账号分别使用新目录，前一个进程停止后再启动。

导入时默认请求高清主码流（`--quality hd`），包括使用 `--previous` 重新导入时。需要标清时显式指定 `--quality sd`，也可选 `auto` 或设备支持的 0 至 5。已有绑定不会随默认值改变。实际画幅和帧率由相机决定，切换后请用 `status` 核对。若画幅变化，需同步更新客流分析配置中的源尺寸并复核标定。

默认 `--channel 1` 是主镜头，双镜头的第二路传 `--channel 2` 并单独登记通道。绑定按设备编号、地区和镜头查重，不依赖显示名和当前 IP。私有候选文件包含账号级令牌，任何能读取它的人都可能获得超出该机位的访问能力。页面仅监听回环地址和受限 Unix 套接字，启用本地认证，仅注册静态页面及米家 API。请勿把授权端口转发到公网。

### 米家局域网连接排查

在绑定前或遇到 `upstream_udp_timeout` 时，可使用 `python -m camera_edge.owner route "$OWNER/door.json"`。命令依赖 Linux 的 iproute2，按 [CS2 初始 UDP 目标](https://github.com/AlexxIT/go2rtc/blob/v1.10.0/pkg/xiaomi/miss/cs2/conn.go)查询当前进程的内核选源，既不发包也不修改路由。其他厂商或协议的实际出口可能不同。

`udp_source_type` 为 `tun` 时检查隧道或代理选路。`same_subnet` 为 `false` 时核对米家设备清单中的当前地址、接入点的路由模式、返回路径和设备隔离。手机通过 Wi-Fi 能访问主机只说明该方向畅通。若无线侧使用独立地址转换，优先让边缘机与摄像头接入同一可互通的设备网络。该检查只给出选路线索，最终以应用程序拿到有效帧为准。

### 米家地址核验与恢复

同一个配置目录对应一个门店网络。在安装目录使用边缘服务账号执行以下命令。前两条命令使用现有绑定向米家查询一次清单，核对该设备的私网 IPv4、出口和邻居缓存。它们不打开登录网页、不取流、不修改文件或系统规则。`status` 只读取运行中服务的本地状态，不发起清单查询。

```bash
python -m camera_edge diagnose door
python -m camera_edge diagnose door --details
python -m camera_edge status
```

日常使用第一条。仅在本机私有终端使用 `--details`，可对照当前绑定 `bound_ip`、清单候选 `candidate_ip`、网卡、选源地址和本设备上次应用的 CS2 规则。身份冲突时不会提供可用候选。不要将明细送至工作台、工单或集中日志。未配置恢复策略时，清单 MAC 只用于比对邻居，`automatic=false`，不判断 CS2 规则。诊断为 `ready` 仅说明本轮检查通过，设备认证和解码仍需实际取流验证。

如需自动恢复，先对照设备和门店网络记录确认 MAC。在 `edge.json` 已登记的米家通道中增加 `recovery`，下例使用合成 MAC。编辑配置后可先用 `check` 和 `diagnose` 检查，安排维护窗口重启边缘服务后生效。删除该字段并重启可关闭自动恢复，保留最后一次提交的来源。RTSP 及 ONVIF 通道继续使用人工绑定。

```json
{
  "id": "door",
  "source_id": "camera-a",
  "fps": 5,
  "entrance": true,
  "recovery": {"mac": "02:00:00:00:00:20", "firewall": "cs2"}
}
```

- 依赖下文 CS2 专用放行规则的现场使用 `cs2`。需由系统管理员安装支持规则摘要的脚本、系统单元和 `acl`，并确认规则已应用。设备地址改变后，管理员先核对差异并按下文更新规则。采集服务没有修改 UFW 的权限。
- 仅在确认无需本组件专用放行规则时选择 `none`。这不会关闭系统防火墙。地址改变时还须有同链路、MAC 一致的 `REACHABLE` 或 `PERMANENT` 邻居记录。缓存缺失或过期会等待，服务不会扫描网段。两种策略都拒绝矛盾的邻居记录、隧道和经网关转发的地址。
- 自动检查使用已确认的账号、地区、设备编号与型号，保留原子设备、镜头、画质及禁音设置。每次只在临时私有 Unix 套接字上查询 go2rtc，查询后关闭。同一服务内同账号、地区和授权版本共用在途请求，完成后缓存 30 秒，最多同时查询两个授权。健康时每 5 分钟核对一次，只报告变化。明确拒绝授权后暂停查询，原有健康流继续供帧，更新授权后恢复。
- 冷启动和断流重试时先检查候选，证据冲突或清单不可用时等待，避免将已转租的旧 IP 当作设备。仅在设备认证、关键帧与连续时间戳预热、有效首帧和二次网络检查通过后，才在同一绑定版本上原子替换主机地址。失败保留原文件，撤销或人工换绑优先。恢复时订阅方按新 `epoch` 清空旧轨迹。通道 `first_ms` 从启动媒体进程前计时，不含清单查询。

`status` 中通道的 `recovery` 提供最近检查结果 `code`、清单查询结束时间 `inventory_utc`、相对当次原绑定的变化 `changed`、网络检查 `network` 和是否等待有效帧 `pending`。最近一次有效供帧核验和地址提交分别记为 `verified_utc` 与 `updated_utc`。本次绑定在当前进程中的换址和回退次数分别为 `migrations` 与 `rollbacks`，服务日志只记录通道别名和事件类别。健康连接即使出现核验警告也可继续处于 `online`。

| 诊断结果 | 现场处理 |
|---|---|
| `auth_required`、`device_missing` | 核对所有权、地区和授权有效性。需要时重新登录并更新绑定 |
| `inventory_unavailable`、`inventory_invalid` | 检查厂商网络、固定版网关和清单格式。只有明确拒绝才停止重试 |
| `identity_conflict`、`address_conflict`、`neighbor_conflict` | 核对设备、网关、租约与 MAC。多台设备在同一清单中共用候选 IP 时需人工核实 |
| `no_route`、`tunnel_route`、`routed_network`、`neighbor_unconfirmed` | 核查选路、网段隔离和同链路证据。跨网络时将边缘节点放在已授权相机网络中 |
| `firewall_unavailable`、`firewall_mismatch`、`firewall_stale` | 依次表示缺少可信摘要、已应用规则与设备或出口不符、配置或端口范围已变更。由管理员核实后应用 |
| `binding_changed`、`commit_failed` | 检查撤销、人工换绑、版本冲突和私有目录权限，确认现有文件后再操作 |
| `stale_candidate`、`frame_timeout`、`upstream_udp_timeout` | 核查设备、解码负载和网络。超时本身不能证明防火墙丢包 |

### UFW 拦截 CS2 换端口回包

只有确认握手被本机 UFW 阻断后才考虑此选项。它适用于直接相邻的 IPv4 设备和已核实的 CS2 报文长度。其他协议、经路由转发或分片的设备需另行验证。[go2rtc 的 CS2 握手](https://github.com/AlexxIT/go2rtc/blob/v1.10.0/pkg/xiaomi/miss/cs2/conn.go)由本机临时 UDP 端口向相机的 32108 发起，同一相机可能从另一个端口应答。核对米家设备标识、局域网地址和 MAC，确认内核日志中握手期间的 UFW 入站拦截。建议为设备和边缘机保留 DHCP 租约。

仓库提供独立的系统单元。它只在管理员启动时添加 [UFW 扩展链](https://manpages.debian.org/trixie/ufw/ufw-framework.8.en.html)规则，使用 [ipset](https://manpages.debian.org/trixie/ipset/ipset.8.en.html) 跟踪相机 IP 与本机端口的组合。仅指定 UID 发往登记设备的 32 字节 IPv4 UDP 请求触发 6 秒窗口。入站还必须匹配物理接口、本机 IP、相机 IP、MAC、本次请求端口、52 字节 IPv4 总长和新连接状态。后续会话沿用原系统的连接跟踪。匹配依据是网络报文特征，应用层仍须通过设备授权。配置中不得放入账号和媒体地址。规则与授权服务分离，普通用户安装不会修改防火墙。

在 Debian 上准备已运行的 UFW、iptables 和 ipset。启用 `cs2` 地址核验时还需 `acl` 包及支持 POSIX ACL 的运行目录。系统单元应用规则后在 `/run/nfc-camera-cs2-evidence` 按 MAC 发布单设备摘要，指定 UID 只能按已知 MAC 查询。停止单元时撤销访问。摘要仅记录上次应用结果，不能证明其他工具此后未改动内核规则或设备已回包。

从仓库的 `scripts/camera-edge` 安装下面两个文件。用管理员私有的 `/etc/nfc-camera-cs2.conf` 登记网卡、本机地址、服务用户 UID 和相机，文件必须由 root 持有且权限为 0600。以下是格式示例，需替换成现场核验值。

```text
eth0 192.168.50.10 1001
192.168.50.20 02:00:00:00:00:20
192.168.50.21 02:00:00:00:00:21
```

升级正在运行的旧版单元时，在维护窗口先用 `sudo systemctl stop nfc-camera-cs2-ufw.service` 撤除旧脚本管理的规则，再执行以下安装命令。停止期间依赖专用规则的新握手可能失败。此单元使用 `RemainAfterExit=yes`，仅重载配置再对活动单元执行 `start` 不会重新生成规则摘要。

```bash
sudo install -D -o root -g root -m 0750 cs2-ufw.sh /usr/local/libexec/nfc-camera-cs2-ufw
sudo install -o root -g root -m 0644 nfc-camera-cs2-ufw.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl start nfc-camera-cs2-ufw.service
sudo ipset list -t nfc_edge_cs2
```

确认服务账号可以读取摘要。对已配置 `recovery.firewall` 为 `cs2` 的通道，用该账号在边缘服务安装目录执行 `venv/bin/python -B -m camera_edge diagnose door`，确认 `automatic=true` 且 `network.firewall=match`。若返回 `firewall_unavailable`，即使单元显示活动，也要核对系统日志、ACL 工具和服务 UID。旧通道的 `not_checked` 表示尚未检查规则。

使用 `sudo systemctl stop nfc-camera-cs2-ufw.service` 撤除本单元管理的窗口和规则。重启主机后按需手动启动。改地址、网卡或端口范围后先核对配置，执行 `sudo systemctl restart nfc-camera-cs2-ufw.service`。手动执行 UFW 规则重载后也须重启此单元并核查命中。管理界面的 `ufw status` 不列出这些扩展链，核查时使用 `sudo iptables -nvL ufw-after-input` 和 `sudo iptables -nvL ufw-after-output`。卸载时先停止该单元，再按需删除上述管理员安装的两个文件及配置。

## 已登记的 RTSP 和 ONVIF

已安装用户从 `$HOME/.local/share/nfc-camera-edge` 目录执行 `source venv/bin/activate`。每路创建一个独立私有 JSON 文件。在授权范围内填写设备手册提供的参数，以下均为合成占位值。只使用可信局域网或本机受控代理，禁止在不可信网络传送明文 RTSP。只接受私有 IPv4 地址、IPv6 本地唯一区域地址和回环 IP，禁止域名、链路本地地址、URL 片段及模板。IPv6 的 RTSP 端口必须显式指定。使用网络隔离或出口规则限制网关可访问的设备，特别是上游 [RTSP 客户端](https://github.com/AlexxIT/go2rtc/blob/v1.10.0/pkg/rtsp/client.go)可能跟随设备返回的重定向。边缘进程不扫描本地网络。

直连 RTSP 时指定授权的只读码流。用户名与口令放在 URL 用户信息内，特殊字符逐字段做百分号编码。网关按 TCP 取视频，关闭音频和对讲。

```json
{"kind":"rtsp","url":"rtsp://127.0.0.1:18554/sample"}
```

ONVIF 使用 [Media 1](https://www.onvif.org/ver10/media/wsdl/media.wsdl) 的具体服务地址和设备提供的 profile token。服务依次调用 GetProfiles、GetStreamUri，仅选唯一匹配项，要求返回的 RTSP 主机与登记的 IP 一致且没有额外用户信息。用户名与口令用于 WS-Security UsernameToken 摘要和 RTSP 读取，设备与主机时钟应同步。若设备确实不要求认证，同时省略这两个字段。设备只接受 HTTP Digest、Media 2 或独立 RTSP 账号时，改用其已授权的直连 RTSP 地址。

```json
{
  "kind":"onvif",
  "url":"http://192.168.10.21/onvif/media_service",
  "profile":"VideoProfile_2",
  "username":"sample-reader",
  "password":"replace-locally"
}
```

## 绑定、更新与撤销

米家、RTSP 和 ONVIF 共用 `bind` 入口。将下列候选路径换成自己的文件。若不使用默认配置目录，给每条边缘服务命令加 `--home /absolute/private/config`，放在子命令之前。服务正在运行时，新绑定会触发取流。现场建议逐台操作，用两张不同测试卡检查机位，在授权的本地消费端确认通道没有串流。

```bash
python -m camera_edge bind door "$OWNER/door.json"
python -m camera_edge bind area "$OWNER/area.json"
python -m camera_edge status
```

更新米家地址或显示名时重新查询清单，使用 `--previous` 指定原绑定文件，防止同名不同设备被误接入。候选文件必须是新路径。例中原绑定在默认配置目录。同账号换发新令牌时应先核实所有对应通道并安排维护窗口，撤销同账号旧绑定后统一更新。

```bash
python -m camera_edge.owner import --directory "$OWNER" --name '测试-01' \
  --region cn --owner-confirmed --previous "$HOME/.config/nfc-camera-edge/door.source.json" \
  --output "$OWNER/door-renewed.json"
python -m camera_edge bind door "$OWNER/door-renewed.json" --replace
```

撤销本地通道使用 `python -m camera_edge revoke door`，再核对状态。绑定文件由服务删除，未绑定状态不会自动重新取流。完成操作后由账号所有者清理不再需要的候选文件和临时授权目录。如需撤销账号级授权，还应在小米账号侧注销相关会话，核查其他使用该授权的设备与服务。仅关闭浏览器或撤销本地通道不会使厂商令牌失效。
