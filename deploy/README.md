# 门店 Docker Compose 部署与迁移

生产环境使用 Linux amd64、Docker Engine、Compose v2、Python 3.12 以上、PyYAML 和 iproute2。所有命令均从项目根目录以部署用户运行。WSL 需要保留实例保活、Docker 自启与直连摄像头的网络。数据库、素材、配置及身份文件放在 Linux 原生文件系统。

## 配置归属

| 入口 | 内容 |
| --- | --- |
| [deploy/.env.example](.env.example) → deploy/.env | 镜像仓库、完整 Git SHA、挂载根目录、UID、GID 和时区。该文件不放业务选项或凭据 |
| [plaza.example.yaml](config/plaza.example.yaml) → /etc/nfc-agent-plaza/config/plaza.yaml | 站点策略。ai 配置共用模型和端点，monitor.site 配置设备拓扑，monitor.gateway 和 monitor.vision 配置内部端口，maps 和 security 配置地图、会话与公开来源 |
| [b1.example.yaml](config/b1.example.yaml) → /etc/nfc-agent-plaza/config/b1.yaml | 可选的经营诊断配置。b1 配置执行服务与记忆归属，保留对旧配置 ai.b1 的读取兼容。A1 图文生成共用的 ai.b1Vision 保留在站点配置 |
| [plaza.env.example](config/plaza.env.example) → /etc/nfc-agent-plaza/secrets/plaza.env | 外部密钥。每行原样填写一个 KEY=VALUE，禁止 export、引号、命令替换和重复字段 |
| secrets/monitor/capture/ | 原有设备来源文件。采流进程可以刷新来源文件 |
| secrets/monitor/devices/ | 标准摄像头与录像机授权、机位、共享读者及虚拟设备标识。仅设备管理器挂载，需受限备份 |
| secrets/monitor/state/、secrets/lianjing/ | 持久化监控及连镜身份。恢复时必须与业务库一起恢复 |
| /var/lib/nfc-agent-plaza/ | shop-data/ 含门店、账号会话、图片、标定与 monitor/traffic.sqlite，a2-data/ 为素材、作品和任务，按轮生成的临时快照位于 shop-data/b1-runs/，models/monitor/ 为视觉模型，lianjing/ 为 PostgreSQL 和生成素材 |
| /var/lib/nfc-agent-plaza/b1-threads/ | B1 原生会话状态，可能包含对话和资料内容。仅工作台和 B1 执行服务挂载，与门店数据库按同一时间点受控备份和恢复 |

默认路径可通过部署参数换根。生成的 runtime/、generated/ 由部署器及设备管理器维护，其中包含敏感信息。不要手工编辑或提交它们。视觉服务用 mode=ro 查询门店主库。SQLite 需要在其父目录创建 WAL 共享文件，不能将整个目录挂为只读。业务策略与密钥文件归部署用户所有，目录权限 0700，文件权限 0600。工作台只取得普通服务账号，初始化任务单独持有连镜管理权限。门店正式用户与游客会话沿用原 SQLite 记录。

## 标准摄像头与录像机

在统一配置指定门店和监控网卡。标准设备可使用 `monitor.site.lanRtsp.bind` 指定绑定的直连 IPv4，省略时要求默认网卡有唯一私网 IPv4。纯标准设备站点设 `capture.channels: {}`，旧 `lanRtsp` 和 `onvif` 的 enabled 均设为 false，cameras 和 devices 分别清空为 [] 和 {}。已接入小米的门店保留原拓扑。详见[工作台操作](../docs/merchant-monitor.md#从工作台接入设备)。

部署器创建权限为 0700 的 `secrets/monitor/devices/`。首次仅用 Compose 启动时也需先由部署用户建好此目录。设备管理器独占 0600 的 registry.json，包含上游授权，与 monitor/state 和业务数据库一并受控备份和恢复。工作台只经 `runtime/data/monitor/devices.sock` 发送同店命令。生成的 devices.json 和 config.json 仅向现有服务提供新增机位的回环路径。配置渲染会保留这些机位。私有登记损坏或门店绑定不一致时应恢复匹配的备份，不要删除登记后强行复用旧投影。

标准机位按需中继使用回环 TCP 18563。授权共享后使用直连地址 TCP 18564 和每路一个 TCP 18100 至 18163 的 ONVIF 端口。局域网发现使用 UDP 3702。为选定读者按需配置防火墙，避免对公网开放。原有固定设备的端口、凭据和共享列表保持独立。仅对受信设备开通接入，变更后核验录像机原有录像时间轴和剩余连接容量。

## 安装与发布

从 [镜像工作流](../.github/workflows/images.yml) 选同一次通过的构建。版本标签发布到 GHCR，发布分支提供短期离线包。整套部署时把 PLAZA_IMAGE_TAG 设为该次构建的完整提交标识。独立发布工作台时，用 PLAZA_WEB_IMAGE_TAG 指定兼容的新版工作台镜像，配置校验器和已启用的 B1 执行服务一同更新，监控与连镜保持原版本。整套升级时移除该项。PostgreSQL 和 DNS 转发器由 [生产清单](compose.yaml) 固定上游摘要。现场禁止编译镜像。开发机如需构建可单独加载 [开发覆盖](compose.dev.yaml)。

仅对空站点创建文件。旧实例先按下文迁移。部署用户对根目录需要有写权限。

```bash
umask 077
install -d -m 0700 /etc/nfc-agent-plaza/{config,secrets/monitor/capture} /var/lib/nfc-agent-plaza
install -m 0600 deploy/.env.example deploy/.env
install -m 0600 deploy/config/plaza.example.yaml /etc/nfc-agent-plaza/config/plaza.yaml
install -m 0600 deploy/config/plaza.env.example /etc/nfc-agent-plaza/secrets/plaza.env
```

填写 ALIBABA_API_KEY、声明真实门店与机位，放入对应的私有来源文件和已校验的 YOLOX 模型。未安装的可选剪辑与前景分割引擎不会被视为可用。启用问答的站点按[经营诊断上线与回滚](#经营诊断上线与回滚)配置。配置文件内的业务数据路径使用容器路径。

部署器根据站点启用 LAN RTSP、ONVIF、WSL 回环和 B1，LAN 出口需限定可信读者。工作台监听 127.0.0.1:3189，连镜监听 127.0.0.1:38180，PostgreSQL 不发布主机端口。容器内使用独立 AliDNS HTTPS 解析，避免代理虚拟 IP 被当作供应商地址。确认本机没有其它 172.30.242.0/28 网络。请保留连镜的公网地址和 TLS 检查。

```bash
python3 scripts/deploy/apply.py --check
python3 scripts/deploy/apply.py
python3 scripts/deploy/verify.py --timeout 90
```

离线包按各自的 image.sha256 校验再导入。若本机已具备清单中全部镜像，可在两条 apply 命令后加 --no-pull。数据库镜像及 DNS 镜像也要核验清单中的摘要。例如在配置好 GitHub CLI 的交付机上运行下列命令，RUN 和 SHA 指定同一次发布。

```bash
bundle=$(mktemp -d)
for image in plaza-web plaza-monitor plaza-lianjing plaza-b1-worker; do
  gh run download "$RUN" -n "$image-$SHA" -D "$bundle/$image" || exit 1
  (cd "$bundle/$image" && sha256sum -c image.sha256 && docker load -i image.tar.gz) || exit 1
done
docker compose --env-file deploy/.env -f deploy/compose.yaml pull lianjing-db lianjing-dns
```

预检允许旧系统在线，不切换监听端口。它验证配置权限、镜像、直连路由和 MAC、视觉模型、评价写作指引与百炼模型目录。正式发布先生成按服务分离的挂载文件，再启动数据库与连镜，执行迁移、账号与渠道对账，检查普通账号、插件、指定模型、无图和单图报价及 TLS。已有库缺少配套凭据会中止。新用户初始积分只发放一次。外部模型故障不会触发监控容器重启。

常规检查不会创建付费内容。首次交付或变更模型后，在有费用授权的隔离测试门店验证正文、视频渲染、下载、入库和播放。历史失败任务保留，需由原用户主动重新提交。联机核验可独立执行。

```bash
docker compose --env-file deploy/.env -f deploy/compose.yaml run --rm --no-deps lianjing-check
```

## 门店局域网入口

门店没有域名时，可单独安装 [Caddy 网关](config/Caddyfile.edge)。手机连接门店 Wi-Fi 后直接输入 `http://<门店IP>/`，无需填写端口或修改路由器的域名解析。这里的 IP 指边缘设备在门店网段的 IPv4。手机上的 `localhost` 指向手机自己。

| 入口 | 打开内容 |
| --- | --- |
| `http://<门店IP>/` | 本网段的顾客首页。即使是管理设备，HTTP 也只开放顾客功能。 |
| `https://<门店IP>/` | 受信管理来源进入工作台，其他本网段设备进入顾客首页。两者均需信任门店证书。 |
| `https://<门店IP>/admin` | 仅管理来源可跳转到工作台，仍须登录。 |
| `https://localhost/`、`http://localhost:3189/` | 边缘设备本机工作台。 |

Caddy 直接连接 `127.0.0.1:3189`，只在选定的内网 IP 上开放 TCP 80、443，并在回环地址提供 HTTPS。防火墙仅允许门店直连网段访问这两个端口，保留业务服务的回环绑定。不要配置公网端口转发、隧道或会把顾客流量改写成管理来源的代理。门店入口不依赖公网 DNS，外部模型、地图等服务仍可能需要联网。

### 安装与切换

先完成上面的应用部署准备。选择支持主机网络的 Linux Docker、systemd 和可访问 Docker 的 `deploy` 账户，确保该账户与 Web 使用相同的状态目录和文件访问身份。在项目根目录预览地址，核对网卡和网段，并提前拉取清单固定的镜像。网关启动时不会下载镜像。

```bash
python3 scripts/deploy/lan_gateway.py --check
docker pull "$(awk '$1 == "image:" {print $2; exit}' deploy/compose.edge.yaml)"
```

默认选择首选路由对应的唯一可用私网 IPv4。多网卡或没有默认路由时，在 `/etc/nfc-agent-plaza/edge.env` 设置 `PLAZA_LAN_INTERFACE` 为门店网卡名。该文件由 systemd 读取，每行写一个 `名称=值`。命令行预览需另行导出相同变量。

- `PLAZA_STATE_ROOT` 默认是 `/var/lib/nfc-agent-plaza`，自定义时须与原 `deploy/.env` 一致。
- `PLAZA_LAN_ADMINS` 留空时仅本机能打开工作台。需要远程管理时，用空格分隔本网段内单个设备的 IPv4，整串加双引号。不要填写网段。管理设备宜保留固定租约，换机或切换网段后及时更新名单。

在原 `deploy/.env` 设置 `PLAZA_CUSTOMER_LAN=1`，保留现场镜像版本和其他业务参数。使用自动地址时，清空固定的 `security.customerPublicOrigin` 和 `CUSTOMER_PUBLIC_ORIGIN`。按上文重新执行预检和应用发布，部署器自动叠加 [Web 只读挂载](compose.edge-web.yaml)。以下命令仅安装独立网关。先确认端口归属，若曾试用旧版，切换时执行 `sudo systemctl disable --now plaza-lan-https.service`，两套入口不能同时运行。

```bash
for file in deploy/compose.edge.yaml deploy/config/Caddyfile.edge scripts/deploy/lan_gateway.py; do
  sudo install -D -m 0644 "$file" "/opt/nfc-agent-plaza-lan/$file"
done
sudo install -m 0644 deploy/config/plaza-lan-gateway.{service,timer} /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl start plaza-lan-gateway.service
sudo systemctl enable --now plaza-lan-gateway.timer
```

### 验收与换网

1. 查看 `journalctl -u plaza-lan-gateway.service -n 30` 和 `systemctl list-timers plaza-lan-gateway.timer`。服务每次执行后退出，约 30 秒后再次检查。网关就绪后才将当前 HTTP 地址写入状态目录的 `lan/public/origin`。无法确定地址时撤下分享地址并停止网关。
2. 用同网段手机打开 HTTP 首页，再扫工作台新生成的门店二维码，核对门店和点位。访问 HTTP 的 `/admin` 应返回 404。连不上时核对 Wi-Fi 访客隔离、网段和主机防火墙。隔离回归可在备好测试镜像后运行 `python3 scripts/deploy/test_lan_gateway.py`，无需真实门店数据。
3. DHCP 换址时仅更新网关，无需重启业务容器。重新打开分享面板，核对并替换已经发出的链接、印刷二维码和写入 NFC 的网址。旧 IP 可能被分给其他设备，长期张贴前建议给边缘设备保留 DHCP 租约。

### 明文与证书

默认分享的 HTTP 链接不加密，同网段通信存在被窃听或篡改的风险。仅在可信网络使用，避免通过明文提交个人信息或私密文件。麦克风等浏览器功能可能受限，参见 [AI 店长试用](../docs/a5-manager.md#局域网-https-试用)。

HTTPS 使用本站 Caddy 的内部 CA。仅在受控设备上安装经核对的根证书，不要求普通顾客安装或忽略浏览器警告。在服务机导出公开证书，通过可信渠道核对指纹后再信任。切换旧网关时须重新核对证书。

```bash
docker exec plaza-lan-caddy-1 cat /data/caddy/pki/authorities/local/root.crt > Plaza-LAN-CA.crt
openssl x509 -in Plaza-LAN-CA.crt -noout -fingerprint -sha256
```

证书卷保留本站 CA，勿导出私钥。停用时先执行 `sudo systemctl disable --now plaza-lan-gateway.timer`，确认当前检查已结束，再执行 `docker stop plaza-lan-caddy-1`。仅停定时器不会关闭端口。将 `PLAZA_CUSTOMER_LAN` 改回 `0` 并重新应用原部署，核对分享来源后再分发链接。按需恢复旧服务，并从测试设备移除不再使用的根证书。

## 经营诊断上线与回滚

首次升级时，将原 `plaza.yaml` 中的 `b1` 和 `ai.b1` 按原层级移入同目录下权限为 0600 的 `b1.yaml`。若已单独部署工作台，先核对在线工作台和执行服务使用的模型与端点，以实际生效值为准。预检拒绝站点文件中的诊断专有设置。发布时，校验器将两份输入合成为仅供工作台挂载的 `generated/web.yaml`，从同一策略派生 `generated/b1-worker.json`。网关和设备管理器继续仅读取站点文件。变更诊断配置后重新执行发布，勿手动编辑生成文件。

部署器在 `PLAZA_STATE_ROOT` 下创建与 `shop-data/` 同级的 `b1-threads/`，权限为 0700。直接使用 Compose 时，部署用户需先建好该目录，工作台即使未启用执行服务也会挂载它。工作台挂到 `/var/lib/plaza/shop-data/b1-threads`，执行服务挂到 `/var/lib/plaza/b1-threads`。视觉服务的门店数据卷不含线程内容。

备份宿主机时单独纳入 `b1-threads/`。若试用版本已将线程写入宿主机的 `shop-data/b1-threads/`，先排空任务并停用旧工作台和执行服务，备份门店库与线程，再将线程移到新的独立目录。迁移时保留目录键和属主，避免覆盖已有线程。部署器不会自动迁移旧目录。

1. 在镜像工作流选择 `scope=b1` 预构建工作台与执行镜像。按同一提交下载 `plaza-web` 和 `plaza-b1-worker`，校验摘要再导入。保留原版本镜像、部署清单、私密配置、门店库及外部文件，先在独立副本完成[退役与恢复演练](../docs/b1-retirement.md)。只读盘点旧会话无需配置执行进程。
2. 在 `b1.yaml` 中按示例填写 `b1.execution` 的 `baseUrl`、`model` 和可选的 `concurrency`。在 `secrets/plaza.env` 分别填入独立随机的 `B1_WORKER_TOKEN` 和已授权的 `B1_RESPONSES_API_KEY`。只保留示例列出的现行字段。若使用 ReMe，请显式填写 `b1.remeShopId` 并核对服务端口和原映射。未配置 `execution` 时不运行执行容器，工作台仍可查阅资料。具体能力与范围见[经营诊断执行服务](../docs/b1-multi-shop.md)。
3. 用 `docker info --format '{{json .SecurityOptions}}'` 核对主机安全模块。启用 AppArmor 时需支持 4.0 策略，由管理员使用 `sudo apparmor_parser --replace deploy/config/b1-worker.apparmor` 加载[执行服务专属策略](config/b1-worker.apparmor)，在主机启动时恢复该策略。它允许无特权子进程创建独立的用户命名空间和临时挂载。运行 `apply.py --check`。部署器从配置推导 `b1` profile，用无外网、无挂载的执行镜像检查真实原生进程与双向工具通信。主机须允许非特权用户命名空间，容器按[系统调用清单](config/b1-worker-seccomp.json)执行，禁止使用特权容器或关闭隔离来绕过失败。主机须允许在独立 PID 命名空间内新建 procfs。托管 CI 在默认路径遮蔽妨碍该挂载时，仅对无网络、无凭证的合成检查使用额外的 AppArmor 路径限制代替 Docker 的遮蔽挂载。生产环境保持默认遮蔽，须以真实部署参数通过自检。离线自检无法判定供应商授权、费用及模型的工具续答兼容性。正式切换前，使用隔离测试门店和批准的端点完成[发布前验收](../scripts/b1-field-tools/methods/validate-b1-analysis.md)，核对停止、断线恢复、权限、原件、明细与来源。
4. 进入维护窗口，停止受理和扫描，排空诊断任务与笔记整理。用原清单停止旧隧道与快照服务，单独保留受控的远端维护通道。执行正式发布。核对执行容器只读挂载 `generated/b1-worker.json` 和 `generated/b1-worker.env`，只对专用线程卷授予读写权限。不得挂载完整门店目录。执行容器经回环访问工作台，外部反向代理须拒绝访问 `/api/internal/b1/*` 与 `/api/b1/store-tools`。原生子进程只访问独立网络中的代理。普通轮次仅提供指向原生程序的 `/proc/self/exe` 链接。计算轮次在独立 PID 命名空间内新建 procfs，禁止映射宿主或外层容器的进程目录。成功领取轮询或续租会刷新心跳，超过 30 秒未更新则探针失败。
5. 检查 `verify.py` 结果、工作台及执行服务日志。核对单店、跨店新目录，以及对话上传分析、旧单表历史、共享成果、笔记和历史补录。出现越权、错误写入、指标错误或关键功能故障时，立即停止受理，终止运行并复核租约、凭据及在途写入，停止执行容器，使用原清单、镜像和配套配置回退。保留切换后的合法业务记录，不能用备份覆盖现库。
6. 观察通过后再按[会话退役](../docs/b1-retirement.md)逐个清理核准的实验会话。远端未完成项与共享原件缺口须先处理。确认无其他消费者，再撤销旧密钥、下线旧服务、移除旧配置。部署器不会自动删除旧线程、旧卷或门店数据。

## 从 systemd 迁移

1. 确认原始路径、已登记设备与站点，备份包含 WAL 的 SQLite 一致性快照、私有凭据、素材和配置。保留原服务定义、启动状态和 WSL 保活。已有原生连镜时，须单独备份并恢复其数据库、素材、账号、JWT 及加密密钥。迁移器会拒绝用空库替代。
2. 在线运行预演，使用新的隔离空目录。--legacy 指向旧 monitor-live 根目录。迁移器读取旧 .env.local 与 b1/web.env，额外的旧服务参数可通过 --service-env 指定，冲突会中止。旧快照文件与隧道参数不再导入。迁移只保留显式设置的 ReMe 门店归属，请对照原门店编号补齐。
3. 将预演导出的根目录填入临时部署参数文件，补齐缺少的外部凭据，执行 --check。不要用预演目录直接上线。
4. 进入维护窗口，暂停新请求，排空任务。停止原 plaza-live.target、LAN RTSP、ONVIF、回环 socket 以及 B1 隧道、上传和分组 socket。确认旧采流进程和写入者已退出。在新的空目标再次运行相同迁移命令，去掉 --dry-run。迁移器检查所有者、摄像头标识、中继读址、标定签名及 SQLite 完整性，不修改源库，不合并既有目标。
5. 核对正式配置和密钥，用正式部署参数执行 apply。确认原账号、顾客入口、各路实时预览、区域和门线、历史统计、热力及新增记录。检查 B1 执行服务的心跳与本轮工具授权。切换期间的采集空档据实保留。核验完成后再禁用旧服务的重复开机启动。WSL 若有任务根据 plaza-live.target 状态维持实例，须改为检查 Compose 项目中的 web 容器，并预留 Docker 启动时间。
6. 回滚时先关闭新入口并停止新栈，保留所有挂载卷。若已有新写入，先核对两边的会话、任务和客流增量，按版本兼容性回迁后再恢复旧服务。切勿直接用旧库覆盖新记录。

```bash
preview=$(mktemp -d)
python3 scripts/deploy/migrate_from_systemd.py --dry-run \
  --config-root "$preview/site" --state-root "$preview/state"
```

## 变更与验收

修改权威文件后重复运行 apply。它会重新校验凭据，保留未变的数据库账号和设备身份，只重新挂载有变化的消费者。verify 按声明的健康检查及实际状态判定，支持在末尾指定服务名。已标定的机位还需通过认证、帧龄、连续序号与规则版本检查。现场验收应另行对比统计库前后快照。仅首页返回成功无法证明外部模型可以生成内容。

## B2 工作台发布与恢复

**选定版本。** 按[安装与发布](#安装与发布)分别保存候选和回退 Web 的完整提交标识、离线包、校验和、镜像 ID 以及匹配的部署参数与配置。私密文件按原权限单独保管。对照现场整套版本、其他已上线功能和挂载逐项确认兼容性。回退版必须能保留新版写入、阻止批量采用或跳过未经当版审校的稿件，且不恢复已失效的审校依据。

**预检。** 配置渲染器与生成器共用 B2 指令读取入口，缺文件或内容空白会阻断部署。联机检查按实际凭据与端点查询百炼目录，同一连接同时校验 A1 和 B2 模型。自定义 B2 端点须用独立凭据，预检不会向其发送目录请求。发布前另行使用获准的模型、样本和预算验证工具调用、独立审校、语义质量、时延及费用。

**隔离演练。** 两个镜像均使用独立网络、临时门店库和测试凭据。先用合成反馈验证首次自动起草，再测详情、混合来源批次、同店 20 条、两店并发、取消、退避和重启重领。缺少指令时核对供应商调用数为零。恢复合成库后切到回退版，编辑、登记回复并再次升级。对照旧页请求、未完成的改写、补问、口吻样例、实际回复快照和版本。启动 Web 就会消费队列，不得将真实备份交给有模型访问能力的演练容器。

**维护与交接。** 暂停新请求，排空可完成的工作，确认旧 Web 和其他写入者已停止。以部署用户在仓库根目录执行下列命令，`STATE` 与备份父目录按实际挂载调整。选择容量充足、受限且持久的备份位置。每次导出都要求来源目录之外的新目录。

```bash
umask 077
STATE=/var/lib/nfc-agent-plaza
work=$(mktemp -d "$STATE/b2-backup.XXXXXXXX")
python3 -m scripts.deploy.b2_recovery --source "$STATE/shop-data/shops.sqlite" --output "$work/backup"
python3 -m scripts.deploy.b2_recovery --source "$work/backup/shops.sqlite" --output "$work/restored"
cmp "$work/backup/pending.jsonl" "$work/restored/pending.jsonl"
```

工具在私有临时区合并稳定主库与 WAL，执行 SQLite 一致性检查，输出完整门店库和仅含未完成任务编号、版本、批次、请求、执行时间、尝试次数及调度时间的清单。终端只报告数量。清单包含等待商家重试的请求，不能用作重放指令。副本含账号会话和门店资料，应限制访问并按保留期清理。素材和其他服务数据仍需另行备份。任一步失败均中止切换。

只启动一个版本连接原库，按[后台调度](../docs/b2-review-reply.md#后台调度)核对清单、租约和尝试次数。不得重扫历史或补发消息。恢复流量后对照[执行日志](../docs/b2-review-reply.md#执行日志)、待处理数量、商家反馈与账单检查异常。

**回退。** 出现越权、错误批量决定、写入丢失或严重语义问题时，立即暂停入口并停止不安全的消费。关闭自动起草不影响显式批次，清空独立密钥可能回落到共享凭据。再次保存当前库与清单，核对在途调用和切换后的人工编辑、登记及决定。确认当前 Web 已退出，使用已演练的兼容镜像与配置接管最新库。禁止用切换前整库覆盖新增写入。没有安全回退版本时保持维护并修复。
