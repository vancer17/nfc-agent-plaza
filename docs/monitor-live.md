# 门店实流接入与值守

用于 Debian 及启用 systemd、可直连相机的 Debian WSL。当前小米适配器只支持 Linux x86_64 和已授权的米家局域网视频设备。工作台、网关和视觉进程仍可独立使用。普通 H.264 摄像头直接按[门店监控](merchant-monitor.md)登记即可。

## 运行结构

```text
已登记的米家相机
   ↓ 一机一路静音高清流
capture → 每机位独立 go2rtc，回环私有别名
   ↓ 原始 H.265
encoder@机位 → libx264，源分辨率和帧间距，无 B 帧
   ↓ 每机位只发布一次
relay → 回环 RTSP，逐路区分发布和读取权限
   ↓ 固定地址
gateway ┬→ WebRTC → 监控台 video
        └→ 本机 RTSP → vision → 统计库与内存观测 → web → SSE 与画面叠层
```

网页只收视频和授权后的观测。采流和检测都不依赖打开网页。与原生 RTSP 登记相比，私有中继让 H.265 的转换发生在两支分流之前。视觉降频、暂停或重启不会改变编码帧率。相机、网络、转码和网关故障仍会影响播放。

## 已部署主机

在 Debian 终端检查运行情况。服务均归系统级 systemd 托管，以部署用户身份运行。浏览器只在同一台主机打开，默认端口 3189。现场核查目录的 `url` 文件保存完整门店链接。访问码只在私有终端查看。

```bash
live="$HOME/.local/share/nfc-agent-plaza/monitor-live"
systemctl list-units 'plaza-live*' --all
sudo journalctl -u 'plaza-live-*' --since '5 minutes ago' --no-pager
SHOP_DATA_DIR="$live/data" npm run monitor:key
```

| 操作 | Debian 命令 |
|---|---|
| 停止分析，保持实时画面 | `sudo systemctl stop plaza-live-vision` |
| 恢复分析 | `sudo systemctl start plaza-live-vision` |
| 只重启入口转码 | `sudo systemctl restart plaza-live-encoder@door` |
| 临时停止整组 | `sudo systemctl stop plaza-live.target` |
| 启动整组 | `sudo systemctl start plaza-live.target` |
| 停止并取消 Debian 启动时自动运行 | `sudo systemctl disable --now plaza-live.target` |
| 恢复 Debian 启动时自动运行 | `sudo systemctl enable --now plaza-live.target` |

现场 Windows 主机另有按需任务 `NFC-Plaza-Live-WSL`。它以当前交互用户运行，仅在监控组活跃时保持 Debian 在线。停止监控组后，任务将在约 15 秒内退出。手动重新启动监控组后，可在 Windows PowerShell 执行 `Start-ScheduledTask -TaskName NFC-Plaza-Live-WSL`。任务没有登录或开机触发器。关机、休眠、注销、强制关闭 WSL 期间无法持续统计。不要同时运行占用相同网关端口的录像演示。

## 新机部署

1. 使用普通用户，准备 Node.js 24、项目依赖和生产构建，按[客流分析](monitor-vision.md)安装 Python 环境及模型。模型使用项目下 `.shop-data/monitor/models`。安装 `iproute2` 和 `iputils-ping`。运行 `npm run monitor:install` 安装 MediaMTX。将 [go2rtc v1.10.0](https://github.com/AlexxIT/go2rtc/releases/tag/v1.10.0) 的 Linux amd64 发行文件放到 `$live/bin/go2rtc`。采流服务在启动前校验内置摘要。
2. 设置 `umask 077`，建立上述 `$live` 和 `$live/capture` 私有目录，均为 0700。通过受信渠道导入设备所有者确认的私有来源文件 `capture/<机位>.source.json`，每个文件权限 0600。格式沿用旧适配器的 `kind`、`url`、`token`、`owner_confirmed`，由 `scripts/monitor/capture/sources.py` 验证。只接受静音视频。账号级授权不能作为 RTSP 密码，也不能放进仓库、终端命令、环境变量或网页。
3. 在 `capture/routes.json` 以机位名为键，逐路保存 `port`、`path`、`mac`。端口和别名不能重复。入口和室内可用 28554、28555。每个别名用 `secrets.token_hex(32)` 在受限目录生成，MAC 须与米家清单和直连设备相符。保持本机别名、下游机位 ID 与原设备对应。文件权限 0600。
4. 使用 `SHOP_DATA_DIR="$live/data"` 临时启动本地工作台，登记并启用真实门店，记下门店 ID，再停止临时工作台。确认摄像机源帧率。以下初始化命令适用于两路标称 20 FPS。初次安装才执行带 `--init-shop` 的命令，已有配置会拒绝覆盖。

```bash
.venv/bin/python -B -m scripts.monitor.live.deploy --init-shop "$SHOP_ID" --fps 20
```

5. 在项目根目录生成并安装服务单元。已有旧机位的门店先按[升级步骤](merchant-monitor.md#从旧版升级)保留机位身份，检查当前目录与 Node 路径，复用原有私有配置。以下命令不会自动更新运行中的服务。重载已启动的进程要安排维护窗口。

```bash
.venv/bin/python -B -m scripts.monitor.live.deploy
systemd-analyze verify "$live"/units/plaza-live*
sudo install -m 0644 "$live"/units/plaza-live* /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now plaza-live.target
```

6. 访问本机工作台，选择门店，用访问码解锁。两路画面自动显示。按[标定步骤](monitor-vision.md#给一个机位设置规则)设置入口和区域。入口必须能看到进出两侧地面。拍不到实际门槛时，临时通道线只能统计穿线次数。两个机位有共同视野时不可相加推算全店唯一人数。

## 局域网录像机共享

录像机选择 **RTSP/TCP**，用户名和密码留空，使用以下示例地址。将 `192.168.50.20` 换成边缘主机的局域网地址。录像机应接入这个出口，避免再向实体摄像头请求一路视频。

| 机位 | H.264 兼容流 | H.265 原始流 |
| --- | --- | --- |
| 门口 | `rtsp://192.168.50.20:8554/door/h264` | `rtsp://192.168.50.20:8554/door/h265` |
| 室内 | `rtsp://192.168.50.20:8554/area/h264` | `rtsp://192.168.50.20:8554/area/h265` |

`plaza-live-lan-rtsp.service` 只允许免密读取已选机位的静音画面。H.265 复用 go2rtc 回环别名，H.264 复用已有转码中继。每个路径首位读者到达时才订阅本机，最多同时 6 位读者，最后一位离开约 10 秒后释放该订阅。录像机不需要登录工作台。实体相机授权、内部中继与监控台访问码保持独立。

### 生成和安装 RTSP 出口

在项目根目录以原部署用户执行，先确认采流和转码正常。以下命令使用 Bash。**已有带账号的部署先按下文「旧版迁移和配置更新」备份。**

```bash
live="$HOME/.local/share/nfc-agent-plaza/monitor-live"
.venv/bin/python -B -m scripts.monitor.live.lan door area
sudo install -D -m 0755 "$live/../mediamtx-v1.23.0/mediamtx" /usr/local/lib/nfc-agent-plaza/mediamtx-v1.23.0
sudo systemd-analyze verify "$live/lan/plaza-live-lan-rtsp.service"
sudo install -m 0644 "$live/lan/plaza-live-lan-rtsp.service" /etc/systemd/system/
```

生成时默认选择 IPv4 默认网卡的唯一私网地址，按掩码确定直连网段。若监控内网使用其他网卡、没有默认路由或有多个候选地址，在 `door area` 前加 `--bind 192.168.50.20` 指定实际主机地址。网段内能访问出口的终端均可免密观看。需要缩小范围时可加 `--allow 192.168.50.25`，可重复传入单个 IP 或直连网段内的 CIDR。ONVIF 继承相同范围。WSL 需启用镜像网络，并允许选定范围访问 TCP 8554。

首次启用时执行以下命令。升级已有部署时，在全部组件更新完成后按下文统一切换。

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now plaza-live-lan-rtsp.service
systemctl is-active plaza-live-lan-rtsp.service
cat "$live/lan/局域网取流.txt"
```

接入说明仅含取流地址。`$live/lan/mediamtx.json` 仍含内部读取凭据，仅由 systemd 通过 `LoadCredential` 投递给局域网出口，勿交给客户端。执行 `sudo systemctl disable --now plaza-live-lan-rtsp.service` 可以单独停用出口及其依附的 ONVIF 和回环转发，工作台与分析继续运行。

### Windows 宿主机查看

WSL 镜像模式下，宿主机访问自己的局域网 IP 可能超时。可用 systemd 回环转发，让本机播放器使用 `127.0.0.1:8554` 和相同路径免密播放。转发源为主机自身的局域网地址。若显式限制读者，需额外传入主机自己的地址，例如 `--allow 192.168.50.20`。此入口对局域网其他主机不可见。

```bash
sudo install -m 0644 "$live"/lan/plaza-live-rtsp-loopback.* /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now plaza-live-rtsp-loopback.socket
```

回环转发由 socket 按需触发，空闲 30 秒后进程退出，保留监听。单独关闭可执行 `sudo systemctl disable --now plaza-live-rtsp-loopback.socket`。

## 两台 ONVIF 虚拟摄像头

`plaza-live-onvif.service` 提供局域网发现、匿名查询和已有 RTSP 地址。它不读取视频，搜索及查询不会触发取流。两台设备共用主机地址，各自保有 UUID、序列号、设备端口和媒体令牌。

| 机位 | 发现名称 | ONVIF 设备地址示例 |
| --- | --- | --- |
| 门口 | Agent Plaza Door | `http://192.168.50.20:18081/onvif/device_service` |
| 室内 | Agent Plaza Area | `http://192.168.50.20:18082/onvif/device_service` |

1. 从同一局域网搜索 ONVIF 设备，选择上述两台，账号和密码留空，使用 RTSP/TCP。服务会忽略旧客户端主动携带的登录字段。Media1 提供 H.264，Media2 提供 H.264 和 H.265。
2. 搜索使用 `239.255.255.250:3702/UDP`，服务器从 UDP 3702 单播应答到搜索方的源端口。检查交换机、无线网络是否允许本地组播，客户端是否允许应答，主机是否放行 TCP 18081、18082 和 8554。只有 RTSP 提供 Windows 宿主机回环入口。
3. 若自动发现失败或录像机按 IP 去重，按地址和端口手动逐台添加。若客户端强制要求认证且不接受匿名模式，可改用[局域网录像机共享](#局域网录像机共享)中的 RTSP 地址。该服务仅支持只读视频接入，不支持云台、配置写入、事件订阅及录像回放，未经过 ONVIF 产品认证。

### 安装 ONVIF 服务

先生成包含 `door`、`area` 四条免密路径的 RTSP 配置。当前虚拟设备声明 1920 × 1080、约 20 FPS。运行时使用系统 Python 3.13、Waitress 和 defusedxml，发现模块需要 Linux IPv4 的 `IP_PKTINFO`。

```bash
live="$HOME/.local/share/nfc-agent-plaza/monitor-live"
sudo apt-get install --no-install-recommends python3-defusedxml python3-waitress
.venv/bin/python -B -m scripts.monitor.onvif.deploy
modules=/usr/local/lib/nfc-agent-plaza/onvif
sudo install -d -m 0755 "$modules"
sudo install -m 0644 scripts/monitor/onvif/{__init__,model,device,discovery,media,service}.py "$modules/"
sudo systemd-analyze verify "$live/onvif/plaza-live-onvif.service"
sudo install -m 0644 "$live/onvif/plaza-live-onvif.service" /etc/systemd/system/
```

首次启用时执行以下命令。只关闭发现及设备查询可执行 `sudo systemctl disable --now plaza-live-onvif.service`，原有 RTSP 路径仍可使用。

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now plaza-live-onvif.service
systemctl is-active plaza-live-onvif.service
cat "$live/onvif/ONVIF接入.txt"
```

### 旧版迁移和配置更新

1. 升级双机位部署前，保留旧版程序和两个配置目录的私有备份。**保留原地的 `onvif/devices.json`**，生成器据此复用 UUID。身份缺失或重复时应先从备份恢复。

```bash
live="$HOME/.local/share/nfc-agent-plaza/monitor-live"
backup=$(mktemp -d "$live/backup.XXXXXXXX")
cp -a "$live/lan" "$live/onvif" "$backup/"
cp -a /usr/local/lib/nfc-agent-plaza/onvif "$backup/modules"
```

2. 按上文依次执行 RTSP 和 ONVIF 的生成、安装命令，跳过首次启用命令。输出的账号配置和两份接入说明会被替换，原有 RTSP 路径、ONVIF 端口和设备身份保持不变。任一步失败时先检查并恢复对应备份。无需重新初始化门店或修改内部授权。
3. 两套配置和模块均已就绪后执行以下命令。重启局域网出口会一并重启已启用的 ONVIF 服务及回环转发，录像机需短暂重连。采流、转码、网关、工作台和检测服务无需重启。

```bash
sudo systemctl daemon-reload
sudo systemctl restart plaza-live-lan-rtsp.service
systemctl is-active plaza-live-lan-rtsp.service &&
    systemctl is-active plaza-live-onvif.service &&
    sudo rm -f /usr/local/lib/nfc-agent-plaza/onvif/auth.py
```

后续更换主机 IP 或调整允许的读者时，依次重跑两个 Python 配置生成命令。使用回环转发且主机 IP 变化时，还需重新安装回环单元。最后重载 systemd 并重启局域网出口。只更新 ONVIF 代码时，重新安装模块后单独执行 `sudo systemctl restart plaza-live-onvif.service`。

### 人工验收

在另一台允许访问的局域网 Linux 主机上使用 Bash、curl 和 FFmpeg。先观察搜索结果，再用匿名 SOAP 请求检查两个机位。以下命令应返回两个不同的 UUID 及各自的 H.265 取流地址。直接用浏览器打开设备地址会得到 405，设备服务只接受 SOAP POST。

```bash
host=192.168.50.20
for camera in door area
do
    port=18081
    if [ "$camera" = area ]; then port=18082; fi
    base="http://$host:$port/onvif"
    curl --noproxy '*' -fsS --max-time 5 -H 'Content-Type: application/soap+xml' \
        --data '<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope"><s:Body><GetEndpointReference xmlns="http://www.onvif.org/ver10/device/wsdl"/></s:Body></s:Envelope>' \
        "$base/device_service"
    echo
    curl --noproxy '*' -fsS --max-time 5 -H 'Content-Type: application/soap+xml' \
        --data "<s:Envelope xmlns:s='http://www.w3.org/2003/05/soap-envelope'><s:Body><GetStreamUri xmlns='http://www.onvif.org/ver20/media/wsdl'><Protocol>RTSP</Protocol><ProfileToken>$camera-h265</ProfileToken></GetStreamUri></s:Body></s:Envelope>" \
        "$base/media2_service"
    echo
done
```

再并发解码四路，各取约 30 秒画面。每路应显示对应编码 `h264` 或 `hevc`、1920 × 1080 和约 600 帧。

```bash
for path in door/h264 door/h265 area/h264 area/h265
do
    (
        result=$(timeout 50s ffprobe -v error -rtsp_transport tcp -select_streams v:0 \
            -read_intervals '%+30' -count_frames -show_entries stream=codec_name,width,height,nb_read_frames \
            -of csv=p=0 "rtsp://$host:8554/$path") || result=FAILED
        printf '%s  %s\n' "$path" "$result"
    ) &
done
wait
```

在边缘主机上分别于取流前、并发取流中及停止 10 秒后核对连接和进程。每台相机应始终保有原来的一条实体连接及相同的套接字标识，允许回环读者数随播放增减。同步核查监控台帧率、热力图和分析结果持续更新。

```bash
sudo ss -tnpe | grep go2rtc
systemctl show -p Id -p ActiveState -p MainPID -p NRestarts \
    plaza-live-{capture,relay,gateway,vision,web,lan-rtsp,onvif}.service \
    plaza-live-encoder@{door,area}.service
```

## 网络变化和故障检查

- 采流服务在冷启动、断流时需要可用的米家账号及清单服务。按原设备、账号、地区、型号和本机登记的 MAC 匹配，在连接前和连续解码后各核验一次直连邻居，再原子保存新地址。健康流不轮询云端。清单不可用时离线重连无法保证。若遇到 `auth_required`，先停采流，更新同账号的授权文件，再启动。不要在运行中直接替换绑定。
- `media_stalled` 表明近 16 秒没有有效视频包时间戳推进。失效机位独立重查清单并重连。每路转码有 45 秒首包时限，成功写出后每包续期 20 秒。底层库卡死时由 systemd 单独恢复该路。观察各单元的 `NRestarts` 和每分钟发布帧率。协议错误也会记录原因类别并退避重试。
- 现场部署设置 `MONITOR_WEBRTC_LOOPBACK=1`，Web、内部 RTSP、WHEP、分析接口与 ICE 都只监听本机。可选的录像机出口有独立的监听范围。摄像头的局域网回包仍须能到达主机。先排除 VPN 绕行、无线隔离和错误网段，避免整体放开防火墙。
- 同设备只变 IP 时不需要更新工作台。实物、镜头、朝向或画幅变动应先停用分析，重新核实源并重新画门线和区域。禁止用原标定直接计算新画面。新统计库独立保存在 `$live/data/monitor/traffic.sqlite`，不会填充旧服务器的报表接口。
- 切换前验证两路同时连续解码 15 分钟，比较关分析和开分析时的逐路浏览器呈现帧率。启用分析后应达到纯预览的 95%。单独重连一路，核对另一路观测序列和视频连接，恢复后必须更换观测代次。关闭网页确认分析仍在运行。累计有效观测 60 秒后检查热力。最后用实走、折返和完整的区域停留核对统计，不能用视频正常代替计数精度验收。
