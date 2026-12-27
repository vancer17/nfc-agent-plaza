# 门店 Docker Compose 部署与迁移

生产环境使用 Linux amd64、Docker Engine、Compose v2、Python 3.12 以上、PyYAML 和 iproute2。所有命令均从项目根目录以部署用户运行。WSL 需要保留实例保活、Docker 自启与直连摄像头的网络。数据库、素材、配置及身份文件放在 Linux 原生文件系统。

## 配置归属

| 入口 | 内容 |
| --- | --- |
| [deploy/.env.example](.env.example) → deploy/.env | 镜像仓库、完整 Git SHA、挂载根目录、UID、GID 和时区。该文件不放业务选项或凭据 |
| [plaza.example.yaml](config/plaza.example.yaml) → /etc/nfc-agent-plaza/config/plaza.yaml | 站点策略。ai 下配置模型和端点，monitor.site 配置设备拓扑，monitor.gateway 和 monitor.vision 配置内部端口，b1 配置主机及绑定，maps 和 security 配置地图、会话与公开来源 |
| [plaza.env.example](config/plaza.env.example) → /etc/nfc-agent-plaza/secrets/plaza.env | 外部密钥。每行原样填写一个 KEY=VALUE，禁止 export、引号、命令替换和重复字段 |
| secrets/monitor/capture/、secrets/b1/ | 原有设备来源文件与 SSH 私钥、主机指纹。采流进程可以刷新来源文件 |
| secrets/monitor/devices/ | 标准摄像头与录像机授权、机位、共享读者及虚拟设备标识。仅设备管理器挂载，需受限备份 |
| secrets/monitor/state/、secrets/lianjing/ | 持久化监控及连镜身份。恢复时必须与业务库一起恢复 |
| /var/lib/nfc-agent-plaza/ | shop-data/ 含门店、账号会话、图片、标定与 monitor/traffic.sqlite，a2-data/ 为素材、作品和任务，b1-data/ 为经营快照，models/monitor/ 为视觉模型，lianjing/ 为 PostgreSQL 和生成素材 |

默认路径可通过部署参数换根。生成的 runtime/、generated/ 由部署器及设备管理器维护，其中包含敏感信息。不要手工编辑或提交它们。视觉服务用 mode=ro 查询门店主库。SQLite 需要在其父目录创建 WAL 共享文件，不能将整个目录挂为只读。业务策略与密钥文件归部署用户所有，目录权限 0700，文件权限 0600。工作台只取得普通服务账号，初始化任务单独持有连镜管理权限。门店正式用户与游客会话沿用原 SQLite 记录。

## 标准摄像头与录像机

在统一配置指定门店和监控网卡。标准设备可使用 `monitor.site.lanRtsp.bind` 指定绑定的直连 IPv4，省略时要求默认网卡有唯一私网 IPv4。纯标准设备站点设 `capture.channels: {}`，旧 `lanRtsp` 和 `onvif` 的 enabled 均设为 false，cameras 和 devices 分别清空为 [] 和 {}。已接入小米的门店保留原拓扑。详见[工作台操作](../docs/merchant-monitor.md#从工作台接入设备)。

部署器创建权限为 0700 的 `secrets/monitor/devices/`。首次仅用 Compose 启动时也需先由部署用户建好此目录。设备管理器独占 0600 的 registry.json，包含上游授权，与 monitor/state 和业务数据库一并受控备份和恢复。工作台只经 `runtime/data/monitor/devices.sock` 发送同店命令。生成的 devices.json 和 config.json 仅向现有服务提供新增机位的回环路径。配置渲染会保留这些机位。私有登记损坏或门店绑定不一致时应恢复匹配的备份，不要删除登记后强行复用旧投影。

标准机位按需中继使用回环 TCP 18563。授权共享后使用直连地址 TCP 18564 和每路一个 TCP 18100 至 18163 的 ONVIF 端口。局域网发现使用 UDP 3702。为选定读者按需配置防火墙，避免对公网开放。原有固定设备的端口、凭据和共享列表保持独立。仅对受信设备开通接入，变更后核验录像机原有录像时间轴和剩余连接容量。

## 安装与发布

从 [镜像工作流](../.github/workflows/images.yml) 选同一次通过的构建。版本标签发布到 GHCR，发布分支提供短期离线包。整套部署时把 PLAZA_IMAGE_TAG 设为该次构建的完整提交标识。独立发布工作台时，用 PLAZA_WEB_IMAGE_TAG 指定兼容的新版工作台镜像，配置校验器会自动使用这一版本，监控、连镜和隧道保持原版本。整套升级时移除该项。PostgreSQL 和 DNS 转发器由 [生产清单](compose.yaml) 固定上游摘要。现场禁止编译镜像。开发机如需构建可单独加载 [开发覆盖](compose.dev.yaml)。

仅对空站点创建文件。旧实例先按下文迁移。部署用户对根目录需要有写权限。

```bash
umask 077
install -d -m 0700 /etc/nfc-agent-plaza/{config,secrets/monitor/capture,secrets/b1} /var/lib/nfc-agent-plaza
install -m 0600 deploy/.env.example deploy/.env
install -m 0600 deploy/config/plaza.example.yaml /etc/nfc-agent-plaza/config/plaza.yaml
install -m 0600 deploy/config/plaza.env.example /etc/nfc-agent-plaza/secrets/plaza.env
```

填写 ALIBABA_API_KEY、声明真实门店与机位，放入对应的私有来源文件和已校验的 YOLOX 模型。未安装的可选剪辑与前景分割引擎不会被视为可用。接入异机经营资料时填写 b1.sshConfig、b1.snapshot、数据源绑定和 QWENPAW_DATA_API_TOKEN，在 secrets/b1 下提供 identity 与 known_hosts。配置文件内的业务数据路径使用容器路径。

部署器根据站点启用 LAN RTSP、ONVIF、WSL 回环和 B1，LAN 出口需限定可信读者。工作台监听 127.0.0.1:3189，连镜监听 127.0.0.1:38180，PostgreSQL 不发布主机端口。容器内使用独立 AliDNS HTTPS 解析，避免代理虚拟 IP 被当作供应商地址。确认本机没有其它 172.30.242.0/28 网络。请保留连镜的公网地址和 TLS 检查。

```bash
python3 scripts/deploy/apply.py --check
python3 scripts/deploy/apply.py
python3 scripts/deploy/verify.py --timeout 90
```

离线包按各自的 image.sha256 校验再导入。若本机已具备清单中全部镜像，可在两条 apply 命令后加 --no-pull。数据库镜像及 DNS 镜像也要核验清单中的摘要。例如在配置好 GitHub CLI 的交付机上运行下列命令，RUN 和 SHA 指定同一次发布。

```bash
bundle=$(mktemp -d)
for image in plaza-web plaza-monitor plaza-lianjing plaza-tunnel; do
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

## 从 systemd 迁移

1. 确认原始路径、已登记设备与站点，备份包含 WAL 的 SQLite 一致性快照、私有凭据、素材和配置。保留原服务定义、启动状态和 WSL 保活。已有原生连镜时，须单独备份并恢复其数据库、素材、账号、JWT 及加密密钥。迁移器会拒绝用空库替代。
2. 在线运行预演，使用新的隔离空目录。--legacy 指向旧 monitor-live 根目录。迁移器读取旧 .env.local 与 b1/web.env，额外的旧服务参数可通过 --service-env 指定，冲突会中止。需要 B1 时同时指定 --identity、--known-hosts、--ssh-config 及 --snapshot-config，后两者使用容器侧 SSH 和快照路径。
3. 将预演导出的根目录填入临时部署参数文件，补齐缺少的外部凭据，执行 --check。不要用预演目录直接上线。
4. 进入维护窗口，暂停新请求，排空任务。停止原 plaza-live.target、LAN RTSP、ONVIF、回环 socket 以及 B1 隧道、上传和分组 socket。确认旧采流进程和写入者已退出。在新的空目标再次运行相同迁移命令，去掉 --dry-run。迁移器检查所有者、摄像头标识、中继读址、标定签名及 SQLite 完整性，不修改源库，不合并既有目标。
5. 核对正式配置和密钥，用正式部署参数执行 apply。确认原账号、顾客入口、各路实时预览、区域和门线、历史统计、热力及新增记录。检查 B1 监听和远端接收确认。切换期间的采集空档据实保留。核验完成后再禁用旧服务的重复开机启动。WSL 若有任务根据 plaza-live.target 状态维持实例，须改为检查 Compose 项目中的 web 容器，并预留 Docker 启动时间。
6. 回滚时先关闭新入口并停止新栈，保留所有挂载卷。若已有新写入，先核对两边的会话、任务和客流增量，按版本兼容性回迁后再恢复旧服务。切勿直接用旧库覆盖新记录。

```bash
preview=$(mktemp -d)
python3 scripts/deploy/migrate_from_systemd.py --dry-run \
  --config-root "$preview/site" --state-root "$preview/state"
```

## 变更与验收

修改权威文件后重复运行 apply。它会重新校验凭据，保留未变的数据库账号和设备身份，只重新挂载有变化的消费者。verify 按声明的健康检查及实际状态判定，支持在末尾指定服务名。已标定的机位还需通过认证、帧龄、连续序号与规则版本检查。现场验收应另行对比统计库前后快照。仅首页返回成功无法证明外部模型可以生成内容。
