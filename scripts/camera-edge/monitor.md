# 门店监控与现场取景

登录工作台后进入「经营管理 → 门店监控」。只有一家获准门店时直接预览，多店时先选店，之后可点标题栏店名切换。取消菜单或重选当前门店均保持播放。仅点击「全屏」时展开视频墙。

- 管理员只能查看已在本机登记的网关通道。新店员按门店和功能授权，勾选「查看实时监控」后可查看获准门店已接入的摄像头。历史账号原有的机位限制继续生效。游客不能进入监控。未获授权的通道不出现在列表或播放器中。
- 切店立即清除本页旧画面、热度与订阅。各标签页可以同时查看不同的门店。要关闭单路，先选中画面，在标题栏「更多操作」中核对名称，再点「关闭当前预览」。选中空窗时此项不可用。「关闭全部预览」释放本页所有分屏和隐藏订阅。全屏时从视频墙右上角进入同一菜单。这两项操作都保留设备、登录与分屏，点选设备可重新打开。
- 退出工作台、远程撤销登录终端或修改用户授权，都会结束对应终端的监控访问。再次登录后按最新权限进入。普通监控不需要另领配对码。
- 现场取景使用独立的单路配对码。仅显式 `MERCHANT_DEMO=1` 且未配置工作台账号的独立演示保留旧商家配对流程。演示浏览器只有一个商家配对，切店配对成功会替换原授权，可从「更多操作」确认结束本浏览器的监控授权。

## 分屏与播放

桌面左侧为纵向摄像头列表。视频墙底栏右侧从左到右依次为单画面、四宫格、一主七辅、十六宫格和全屏。鼠标悬停或用 Tab 聚焦图标可查看名称。翻页按钮按需显示在左侧。桌面只有一路时默认单画面，两路及以上默认四宫格。手机默认单画面，可选四宫格。桌面和手机按店分别保存分屏偏好，旧桌面双画面偏好迁移为四宫格。各分屏共用相同的画面外框，临时放大不改变偏好。

- 画面右上角显示「实时」「兼容流」或「低帧率预览」，小窗缩写为「实时」「兼容」「低帧」。左上角显示热度状态，左下角显示设备名。选中、悬停或用键盘聚焦时，右下角提供放大或还原操作。一主七辅中的选中辅窗还提供「移至主窗」。
- 摄像头不足时保留空窗，离线时保留设备位置。点空窗再选设备可移动画面，拖到已占用窗口可交换位置。满屏时从列表引入其他设备会提示确认替换。单击选择窗口，双击临时放大或还原。
- 每页最多同时播放四路，其他已分配的在线设备显示「待播放」。点选后确认要暂停的设备，再切换播放。桌面在原页切分屏或临时放大时优先复用健康播放器，隐藏通道不显示画面或热度，保留的通道也占用四路额度。主动翻页、关窗、版本改变、离店或撤权时释放对应订阅。翻页后返回时优先选中该页上次查看的摄像头。切到单画面时跟随当前高亮窗口。空窗不请求画面和热度。
- 网关最多共享编码四个不同通道。升级时同步更新 Web 和监控桥。控制或媒体连接明确报告容量不足时（包括 WebSocket 关闭码 4429），页面提示稍后手动重试，避免反复请求或回退到 JPEG 增加负荷。

## 后台与恢复

商家监控以浏览器报告的页面可见性为准。窗口失焦或被其他应用遮挡时，若页面仍可见，预览继续。现场取景使用独立的 JPEG 请求，页面隐藏时立即暂停。两种入口都不改变边缘采集和客流统计的运行状态。

| 商家页面状态 | 预览行为 |
| --- | --- |
| 短时隐藏 | 立即遮住旧帧、移除热度、暂停 JPEG 轮询。桌面宽限为 15 秒，手机布局为 5 秒。期间保留已建立的健康控制连接和 WebRTC、MSE 订阅，允许目录续租，停止新取票和后台重连。MSE 待处理队列超过 32 片或 4 MiB 即释放该路。 |
| 宽限内返回 | 复用健康连接，兼容流追到最新缓冲末段。等待新帧时间戳推进后显示，按当前设置重新获取热度。后台断开的单路回到前台再尝试恢复。 |
| 宽限到期、离页或冻结 | 到期后释放本页连接并停止目录续租。收到 `pagehide` 或 `freeze` 时立即释放。浏览器可能延迟执行计时器，返回时还会核对实际截止时间。 |
| 已释放后返回 | 先复核当前门店目录，按有效授权和机位版本恢复播放。原页面仍在时保留分屏、焦点、手动空窗与热度设置。恢复或续租遇到网络错误或服务端 5xx 时，间隔 1 秒、2 秒各重试一次，持续失败提示手动重试。 |

正常播放中连续 1 秒未呈现新帧即遮住旧画面。流式播放器尝试恢复本机播放，检查 WebRTC 入站字节或 MSE 分片接收量。持续收包时最多再等待 2 秒。确认收包停滞或恢复超时后再尝试降级。

WebSocket 关闭码 4401 可能表示播放租约过期。页面先清屏，在前台复核当前店的目录，成功后才能重新取票。HTTP 401 或登录到期则停止预览并返回工作台登录页。独立取景和演示入口仍提示重新配对。目录返回 403 时提示未授权，423 时提示机位维护。

## 用合成画面核查

在仓库根目录运行 `node_modules/.bin/vitest run src/server/monitor src/components/monitor` 可用模拟连接检查播放器、授权和工具栏。下列步骤用于浏览器联调。

使用 Linux、Caddy、Node.js 24.22.3、已完成 `npm ci` 的仓库和按 [客流分析](traffic.md) 中 `monitor-requirements.txt` 安装的 Python 虚拟环境。这个例子不需要模型、真实门店、摄像头、手机或公网。以下命令从仓库根目录执行，保持在同一个 Bash 会话内。`py` 应是该虚拟环境 Python 的绝对路径。

```bash
umask 077
lab=$(mktemp -d)
mkdir "$lab"/{web,shops,edge}
export SHOP_DATA_DIR="$lab/shops" MERCHANT_ACCESS_DIR="$lab/web"
export MERCHANT_ORIGIN=http://127.0.0.1:37891 MONITOR_STREAM=1
unset MONITOR_ORIGIN MONITOR_ACCESS_DIR MERCHANT_DEMO
node scripts/account-setup.mjs
(cd scripts/camera-edge && exec "$py" -B -m tests.test_traffic_monitor --live-fixture "$lab/edge") &
fixture=$!
```

确认 `$lab/edge/edge.sock` 与 `$lab/edge/traffic-heat.sock` 已出现。合成通道名称为测试-01、测试-02，第一路左侧有遮挡，第二路模拟两排餐桌间的行走和停留。样例计划在启动时所在五分钟桶起点后一小时结束。

```bash
(cd scripts/camera-edge && exec "$py" -B -m tests.test_native --fixture "$lab/edge") &
native=$!
(cd scripts/camera-edge && exec "$py" -B -m monitor \
  --config "$lab/edge/plan.json" --runtime "$lab/edge" --db "$lab/edge/traffic.sqlite" \
  --stream-socket "$lab/edge/live.sock" --access-dir "$MERCHANT_ACCESS_DIR" --origin "$MERCHANT_ORIGIN" \
  --socket "$lab/edge/monitor.sock" --allow-channel a --allow-channel b) &
bridge=$!
node_modules/.bin/next dev --hostname 127.0.0.1 --port 37892 &
web=$!
cat >"$lab/Caddyfile" <<EOF
{
    admin off
    auto_https off
}
http://127.0.0.1:37891 {
    bind 127.0.0.1
    @monitor path /api/monitor/live /api/monitor/media
    reverse_proxy @monitor unix/$lab/edge/live.sock
    reverse_proxy 127.0.0.1:37892
}
EOF
XDG_CONFIG_HOME="$lab/config" XDG_DATA_HOME="$lab/data" caddy run --config "$lab/Caddyfile" &
proxy=$!
```

等待开发服务就绪，在浏览器中打开 `node scripts/account-setup.mjs` 打印的初始化链接，创建测试管理员。通过「门店管理」注册测试门店，打开该店配置，在地址栏 `/merchant/stores/{id}` 中读取门店编号。下面的 `--edge` 和 `--gateway` 分别对应合成计划的 `shop` 和 `gateway`。

```bash
read -r -p '测试门店编号 ' shop
node scripts/monitor-access.mjs bind --shop "$shop" --edge sample --gateway local \
  --socket "$lab/edge/monitor.sock" --channels a,b --heat --manage
printf '%s/merchant/monitor?shop=%s\n' "$MERCHANT_ORIGIN" "$shop"
```

在已登录的浏览器中打开打印出的地址，应直接进入预览。仅记录页面可见性、请求路径、状态码、连接次数、播放方式和恢复耗时，不保存画面、请求体、票据或 Cookie。

1. 在 1440、768 像素宽度下检查左侧设备列表、底栏右侧图标顺序和键盘提示。两路设备在四宫格、一主七辅、十六宫格中应分别留有 2、6、14 个空窗。在 390、320 像素和手机横屏下检查单画面、四宫格及全屏操作，确认控件可触达。
2. 选中测试-02，切到「热力图」，交替点「停留」和「经过」，再切回「实时画面」。在全屏中重复，保持视频区和底栏边界稳定。连续 30 轮切换四宫格、单画面、四宫格、一主七辅、十六宫格，再回到四宫格。健康的两路应保持原轨道，核对 PeerConnection、媒体订阅和兼容 WebSocket 的创建和关闭次数。
3. 在四宫格选中测试-01，点「更多操作 → 关闭当前预览（测试-01）」，保留测试-02 的热度设置。桌面分别隐藏 2、10、20、60 秒，手机分别隐藏 2、10 秒。切标签、最小化或用其他窗口遮挡时核对 `document.visibilityState`。按上表检查连接复用、释放及恢复顺序。复核通过后应保持测试-01 空窗，测试-02 等待新帧和新统计。分别核查 WebRTC、MSE 和 JPEG，记录实际使用的方式。
4. 从更多菜单「关闭全部预览」，再从列表重新打开。在独立浏览器中登录只获准查看测试门店实时监控的新店员账号，确认可以查看 a、b 两路，不能访问其他门店、热力图与设备管理。若有旧版仅获准通道 a 的账号，复核其仍不能访问 b。在管理员端撤销店员的终端，确认画面与订阅同时清除，管理员画面继续播放。模拟 4401 时检查目录复核先于取票，复核返回 401 时应进入登录页。
5. 执行 `node scripts/monitor-access.mjs unbind --shop "$shop"` 后，管理员也不能继续查看该店。合成采集和统计仍应正常运行。

完成后仅停止上述临时进程，临时目录内有工作台账号库，核对位置后清理。

```bash
kill "$proxy" "$web" "$bridge" "$native" "$fixture"
wait "$proxy" "$web" "$bridge" "$native" "$fixture"
```

## 连接已授权的门店

1. Web 与边缘进程部署在同一台 Linux 主机。先更新 Web 和监控桥，再开放新站点。Web 与本机工具使用相同的 `MERCHANT_ORIGIN` 和 `MERCHANT_ACCESS_DIR`，如果保留旧 `MONITOR_ORIGIN`、`MONITOR_ACCESS_DIR`，两组值必须分别一致。首次安装使用 `node scripts/account-setup.mjs` 打印的链接创建管理员。已有账号库按[本地账号说明](../../docs/local-accounts.md)备份后执行 `node scripts/account-setup.mjs --upgrade`。站点使用可信 HTTPS 完整 origin，不含尾斜线。仅回环调试允许 HTTP。反向代理保留 Host、Origin、浏览器同源标志和站点登录 Cookie，禁用监控 API 缓存、凭据和请求体记录。
2. 使用 Web 账号独占的 0700 绝对目录存放 `monitor.sqlite`，与素材、经营库和边缘密钥分开，放在仓库之外。签发工具与 Web 运行账号相同。生产试点为边缘进程使用另一普通账号。只共享专用套接字目录，目录属主为边缘账号，属组为仅含必要账号的专用组，权限 0710，父目录需可穿行。指定 `--web-uid` 后套接字为 0660，逐连接核对实际 UID。同账号调试时省略此参数，目录 0700，套接字 0600。不要向 Web 账号开放 P0 套接字、摄像头地址、密钥或客流库。
3. 使用同一版本的[采集端](README.md)、[客流分析环境和私有计划](traffic.md)。逐路核准来源、稳定机位、画幅、遮挡和观看期限。`--allow-channel` 每次只指定一路，可重复。默认和跨账号部署使用 544×320 遮挡 JPEG，选中窗约 4 帧/秒，其他可见窗口约 2 帧/秒。启用下节流式模式后按需使用原画幅。P1 未启动时仍可预览，实时热度不可用。监控不启动录像或 P0，不提供音频、云台或回放。
4. 已通过 `traffic-install.sh` 安装的环境中，边缘账号可使用下面的命令，将监控桥纳入既有 `nfccamera.slice` CPU 预算。示例假设已核准 `door` 和 `hall`，`socket` 为专用目录内的绝对路径，`web_uid` 为实际 Web 账号的数字 UID。默认读取本账号的 `~/.config/nfc-camera-edge/traffic.json`、`$XDG_RUNTIME_DIR/nfc-camera-edge` 和 `~/.local/state/nfc-camera-traffic/traffic.sqlite`。计划变更、到期或墙钟跳变后需重新检查和启动。

```bash
app="$HOME/.local/share/nfc-camera-traffic"
systemd-run --user --collect --unit=nfc-camera-monitor --slice=nfccamera.slice \
  --working-directory="$app" -p UMask=0077 -p NoNewPrivileges=yes -p LimitCORE=0 \
  -E OPENBLAS_NUM_THREADS=1 -E OMP_NUM_THREADS=1 \
  "$app/venv/bin/python" -B -m monitor --socket "$socket" --web-uid "$web_uid" \
  --allow-channel door --allow-channel hall
```

5. 由安装人员在 Web 端的仓库根目录执行 `node scripts/monitor-access.mjs bind --shop "$shop" --edge "$edge" --gateway "$gateway" --socket "$socket" --channels door,hall`。默认仅预览，按门店需要追加 `--heat` 开放热度、`--manage` 开放显示名与分组、`--operate` 开放长期计划中的设备及分析操作。旧配对不会自动转为长期授权。重复绑定会替换此店整份配置并令旧连接失效。解除工作台的映射使用 `node scripts/monitor-access.mjs unbind --shop "$shop"`，不影响摄像头来源绑定和采集。
6. 在工作台为店员分配门店和业务权限。实际授权同时受账户、门店绑定、边缘允许通道和机位版本约束。新增或替换物理设备时，需重新核对所有获准查看该门店监控的成员。设备离线时保留窗口位置。页面可见性及停帧处理见[后台与恢复](#后台与恢复)。机位画幅或配置修订不符时不再交付旧图。对画幅相同的转向、巡航或变焦无法自动感知，需要按下文进行维护。

## 长期运行与管理设备

使用[长期客流配置](traffic.md)中的 `mode: continuous`，保留原授权 `start`、门店、来源和修订，移除 `end`。无模式的旧配置继续按原截止时间执行。迁移时先确认设备所有者允许持续运行，备份配置后依次停止监控桥、分析和采集，按相反顺序启动。P0 的绑定、门店映射与浏览器登录各自管理。用户关闭页面、注销或观看到期只回收播放资源。

- 确认该用户已开启 linger，`nfccamera.slice` 及 CPU 限额生效。仅为已批准长期运行的门店将三个用户服务加入 `default.target`，可运行 `systemctl --user add-wants default.target nfc-camera-edge.service nfc-camera-traffic.service nfc-camera-monitor.service`。分析和监控单元配置 `After=`、`Requisite=` 和 `PartOf=nfc-camera-edge.service`，并用 `systemctl --user add-wants nfc-camera-edge.service nfc-camera-traffic.service nfc-camera-monitor.service` 在采集重启时一并恢复。限时任务不要启用这组自启动依赖。
- 依赖已核准 CS2 应答规则的现场，先确认管理员维护的逐机规则有效，再用 `sudo systemctl add-wants multi-user.target nfc-camera-cs2-ufw.service` 随主机启动。规则仅用于摄像头握手。浏览器媒体端口另行配置。
- 只有同账号流式部署中、已绑定 `--operate` 的长期计划才可操作预登记机位。店员的接入与启停、移除、客流分析权限分开授予，均不要求标签编辑权限。标签编辑需 `--manage` 及对应账号授权。停用保留绑定，暂停分析保留预览，移除经确认后清除该路本地绑定和操作策略。暂停和恢复不会补计缺测时间。厂商授权失效需由所有者更新。
- 添加或更新来源前，在本机私有目录准备已核验的独立来源文件，运行 `venv/bin/python -B -m camera_edge prepare door /私有目录/候选文件.json`。在「管理设备」对应机位输入接入码，五分钟内单次有效。来源、现有绑定或策略变化后需重新准备。工作台不接收原始地址和设备口令。新增物理机位仍需登记通道、遮挡、标定和网关准入。站点配对码与设备接入码不可混用。

## 启用流式预览

本机试点使用同一非特权账号运行监控桥、Web 和反向代理。这个模式要求该账号能够只读核验工作台账号和监控绑定所在的同一私有库。跨账号隔离部署保留上一节的短连接方案。安装任务只使用独立授权的单路 JPEG。不要为启用流式预览放宽目录权限。

1. Web 环境设置 `MONITOR_STREAM=1`，保留工作台的 `MERCHANT_ORIGIN`、`MERCHANT_ACCESS_DIR`。按上节启动普通监控桥，省略 `--web-uid`，追加以下参数，两个套接字均需在本机账号独占的 0700 目录内。监控桥与 P0、P1 共用 `nfccamera.slice`。

   ```bash
   --stream-socket "$XDG_RUNTIME_DIR/nfc-camera-monitor/live.sock" \
   --access-dir "$MERCHANT_ACCESS_DIR" --origin "$MERCHANT_ORIGIN"
   ```

2. 同一 HTTPS 站点中仅将以下两条路径交给流式网关。按运行账号调整 UID，其余请求保持原有代理。禁用请求体和凭据日志，不公开 P0、go2rtc 或管理端口。

   ```caddyfile
   @monitor path /api/monitor/live /api/monitor/media
   reverse_proxy @monitor unix//run/user/1000/nfc-camera-monitor/live.sock
   reverse_proxy 127.0.0.1:3000
   ```

3. 工作台复核登录终端、门店与机位授权，通过 `POST /api/monitor/ticket` 签发 15 秒一次性票据。每页一条控制 WebSocket，在首条消息兑换。网关通过同源 HttpOnly 登录 Cookie、会话状态及绑定版本复核票据和设备指令。独立媒体连接绑定同一登录与活跃控制编号。安装了账号表的网关拒绝旧商家配对 Cookie。目录约每 10 秒复核门店，按登录终端和门店维护 25 秒播放租约，自动续期不替换媒体连接。每 250 毫秒检查一次 SQLite 版本，变更时复核活跃会话。注销、账号改权、移除门店映射及计划结束均释放媒体。门店归属单独变化有短租约延迟。
4. 浏览器优先协商 WebRTC H.264。由浏览器发起局域网 UDP 连通检查，未配置 STUN 或 TURN。协商或解码失败时尝试同源 WSS 上的 fMP4/MSE，最后回退到低帧率 JPEG。页面角标标明当前方式。明确的撤权或版本错误终止旧会话。关闭流式部署时移除 Web 开关并重启 Web，再移除代理匹配和监控桥的三个流式参数。
   网关可在内网 IPv4 入口上追加 `--rtc-udp-ports 25600-25615`，先核对监听和系统动态端口范围。将入站规则限定到实际网卡、门店子网和本站地址。例如 `sudo ufw allow in on "$LAN_IF" proto udp from "$LAN_CIDR" to "$LAN_IP" port 25600:25615`。每个 WebRTC 对端独占一个 UDP 端口。关闭连接释放端口，池满时允许兼容播放。变更网卡或地址时同步复核入口、证书和规则。

   浏览器分别为候选收集、连接、首帧预留 2、5、3 秒，总计最多 8 秒。焦点通道兼容播放期间，在前台按 30、120、300 秒间隔或网络恢复事件尝试回升，收到新帧再替换兼容流。网关记录 ICE、握手耗时、订阅及编码器数量。开发者可在视频元素的 `data-protocol`、`data-first-frame-ms`、`data-fps` 查看当前协议和呈现指标。浏览器支持时，`data-first-frame-received-ms` 记录首帧完整接收耗时。勿记录完整协商报文、配对信息或画面。

5. P0 按需向同账号的桥传递独立的原画幅 I420 帧。桥在内存中遮挡后按源 PTS 共享单路 H.264 软件编码，约一秒一个关键帧，无合成补帧。每窗短队列溢出时丢弃剩余预测帧，等待下个关键帧。最多同时编码四路，超过两路时非焦点通道限至约 10 帧/秒。P0 一级压力下限制原画幅分支，二级压力下关闭此分支。原有分析抽样、序号和预算保护独立生效。

验收时以浏览器 `requestVideoFrameCallback` 元数据的 `presentedFrames` 增量除以实测时长，并核对 `getVideoPlaybackQuality()` 的总帧和丢帧增量。浏览器可能合并回调。分别记录进入预览至首帧耗时和持续播放帧率。拍摄到屏幕的延迟需独立时标测量。

## 启用和解释热力图

在视频墙顶栏切换「实时画面」与「热力图」。只有焦点窗口叠加热度，其他窗口继续显示实景。直接点「停留」或「经过」切换指标。热区范围自适应，不透明度固定为 80%，无设置弹窗或历史选择。

将以下字段合入**单个**获准的固定通道，调高 `revision` 并按客流服务要求更新生效时间。`heat_exclude` 可省略。它最多接受 16 个多边形，各有 3 至 64 个归一化顶点。它只限制热度，不遮挡视频或改变客流统计。隐私遮挡始终使用 `exclude`。不要从画面自动推断桌面或区域。

```json
{
  "heatmap": true,
  "heat_exclude": [[[0.4,0.3],[0.6,0.3],[0.6,0.5],[0.4,0.5]]]
}
```

- 启用后由 P1 使用已确认的单镜脚点生成 34×20 汇总网格。客流事务成功后才把增量加入内存，每五秒封片，每路环形缓冲最多 720 片，不保留当日累计。线上不再写热度表，保留已有历史。只有显式 `--offline-heat` 的非流式离线对账可读取旧桶。无图像、个人编号或逐点轨迹落入热度存储。关闭预览不影响后台统计。
- 累计停留按有效观测时长累加人秒。经过次数按稳定离格后进入网格计次，首现、轻微抖动和断流缺口不补计。单人可能经过多格，员工也可能在画面中。不能将各格相加推断进店人数、支付情况或每平方米人流。
- 仅使用内存中最近 5 分钟的滚动汇总，选中通道时读取一次，此后每 5 秒刷新。进程重启、换源或代次变化后重新积累。至少观测 60 秒且覆盖达到 80% 才出图。停留单格至少 0.5 人秒、全窗至少 5 人秒，经过单格至少 2 次、全窗至少 3 次。缺测、样本不足与有效空场分别提示。汇总及样本门槛不能保证相邻快照差分隐私，热度只向获准人员开放。
- 默认自适应。相邻活跃格增强宽尺度底色，经过使用较窄尺度。隐私区和热度排除区阻断扩散，低值逐渐透明。当前窗口有效活跃格的 P98 作为相对色阶，最低上限为 10 人秒或 4 次。同一通道、版本、指标和时段内新值占 20%，前次色阶占 80%。颜色不能直接跨镜比较。

## 独立的手机取景任务

1. 先确认移动过程中可能出现的画面均获授权。范围不明确时先在本机或厂商工具核对。停止同一运行目录的普通监控桥和实时 P1，保留 P0。整个计划的实时统计与普通预览都会中断。不同模式需使用同一计划路径、运行目录、门店及网关。
2. 由边缘账号沿用上面的受限运行命令，将末尾通道参数改为 `--allow-channel door --install`。维护独占运行目录与计划，普通预览或实时分析仍在运行时取景启动失败。计划旁的 `.maintenance.<shop>.<gateway>.json` 持久记录待复核机位，请保留该文件。
3. Web 账号签发 `node scripts/monitor-access.mjs issue --shop "$shop" --edge "$edge" --gateway "$gateway" --socket "$socket" --channels door --install`，仅允许单路。默认有效 30 分钟，`--minutes` 最长 480 分钟。配对码五分钟内单次兑换，同一编号最多尝试五次。使用 `node scripts/monitor-access.mjs revoke "$id"` 撤销该任务。打开输出的 `/ops/camera-tasks/{shop}`，经独立配对后查看九宫格、帧龄、定格和全屏。定格时仍检查设备与授权。结束配对不停止采集，也不自动恢复统计。
4. 停止取景进程。检查画幅、遮挡、门线、分区和跨镜关系，更新计划中的通道修订及生效时间。以从 1 提升至 2 为例，在边缘安装目录执行 `venv/bin/python -B -m monitor --allow-channel door --approve-revision 2`。非默认路径需沿用 `--config` 和 `--runtime`。核准后按既有授权重新启动常规服务。新机位只能看到新版本累积的热度。
