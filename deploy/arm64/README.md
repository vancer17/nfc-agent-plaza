# 在 Q1 上交付 Agent 广场

这套清单对应已有一套旧广场的 Q1。两套服务各用自己的 Docker 项目和数据目录。顾客和店员都在门店网段通过同一个 IP 的 80 端口访问。浏览器无需解析域名、配置证书或使用 SSH 转发。Web 进程继续监听盒子的 127.0.0.1 端口 3189。

| 访问路径 | 打开内容 |
| --- | --- |
| `http://盒子当前IP/` | 顾客首页。单店直达门店，多店选店 |
| `http://盒子当前IP/merchant` | 工作台。未登录时会跳转到同站登录页 |
| `http://盒子当前IP/plaza` | Agent 广场，保留原有游客和登录展示逻辑 |

直接输入 IP 始终进入顾客首页。工作台和登录页原有的首页链接会根据同站 Referer 返回 `/plaza`。浏览器屏蔽来源时，请直接打开 `/plaza`。Referer 只用于导航。

网关核对门店网段和目标地址，处理首页导航，并拦截网关自身及内部执行接口。Next.js 图片优化器只允许读取公开静态图片。其余请求统一转发给 Web。新增业务页面、接口或请求方法无需更新网关。新增内部服务接口应放在受保护的 `/api/internal/` 下，并在服务端校验调用身份。

Web 根据登录会话、门店归属和具体操作决定访问权限。同一浏览器可以同时持有工作台和顾客会话。顾客创作和接待使用各自的匿名凭据，商家创作和接待预览需要有效的工作台身份。已有账号的站点沿用现有自主注册规则，新注册账号拥有独立的工作台。

同一个 IP 曾经提供过 HTTPS 时，浏览器会阻止 HTTP 覆盖旧的同名 Secure Cookie。这会导致登录接口返回成功，进入工作台却又跳回登录页。网关在 HTTP 侧使用独立的 `plaza_lan_session`，统一转发时将其转换为应用原有的会话名称。首次从 HTTPS 切到 HTTP 时需要重新登录一次，无需清除旧 Cookie。

**只在可信网络中使用。** HTTP 明文传输密码、会话和上传内容。登录控制无法保护传输链路。需要保护这些内容时应先部署受信任的 HTTPS。普通浏览器通过局域网 HTTP 无法申请麦克风，顾客可以打字。

## 先确认现场条件

- Q1 使用 Alpine、OpenRC、Docker Compose 和 ARM64。先登记 SSH 主机指纹，确认盒子有 Python 3.11 或更高版本、ip、arping 命令和门店网卡。交换机和 Wi-Fi 需要允许同网段设备访问盒子。更换网络时还要单独检查监控设备绑定和维护配置。复制站点会话时保留密钥，ONVIF 广播标识按设备派生，以便开发机继续运行。
- 现场需保留旧项目对应的连镜、监控、PostgreSQL 和 DNS 镜像。先确认版本、二进制来源和镜像标识。将已验证的 pg-preload 与 pg-shmem.so 复制到 /opt/plaza-q1，由 root 所有，权限 0644。该兼容层只处理 PostgreSQL 的小型共享内存头，数据卷另有排他锁。更换内核或 PostgreSQL 大版本前重新验收。
- 在复制密钥前检查厂商 Docker 端口。将 plaza-guard 和 plaza-limits 安装为 /etc/init.d 下的 OpenRC 服务，按 0755 赋权，用 rc-update add 加入 boot，首次手动 start。前者只限制门店网卡上的 2375，后者在混合 cgroup 的 unified 层级配置进程上限。核对 IPv4 和 IPv6 规则、各组 pids.current 和 pids.max。新安装的机器务必检查启动顺序。
- 先核算 Docker 数据盘可用容量，给离线导入、视频中间文件和回滚留空间。备份写到开发机的私有目录。不要清理云手机、旧容器或旧镜像。

## 准备版本和数据

1. 通过发布镜像工作流依次选择 arm-core、arm-sqlpage 和 arm-creative。核对每个 Actions 产物的摘要，解包后执行 `sha256sum -c image.sha256`。Web、B1、SQLPage、C1 通过 docker load 导入。剪辑引擎是目录归档，解压到 /var/lib/plaza-q1/a2-occ，确保用户 1000 可以只读访问及执行。开发机也可用 creative/prepare-occ.sh 从同一锁文件导出，其中 OCC_SOURCE 指向含上游固定提交的仓库，RUNNER_TEMP 指向专用工作目录。
2. Caddy 使用官方 2.11.2-alpine 的 ARM64 构建。源清单摘要为 `sha256:834468128c7696cec0ceea6172f7d692daf645ae51983ca76e39da54a97c570d`。离线加载后核对镜像 ID 为 `sha256:b6e5d14867528ed7ac3dbcea6e8d99be33be0e41d34ada04cab1a7587360810d`。门店入口使用 HTTP，不挂载证书目录。
3. 在开发机执行 `bash deploy/arm64/bundle.sh 新目录`，将生成文件按原层级复制到 /opt/plaza-q1。应用用户需可读挂到容器内的文件。只在现场的 .env 里设置 FACTORY_WEB_IMAGE、FACTORY_WORKER_IMAGE、FACTORY_SQL_IMAGE、PLAZA_C1_IMAGE，填入各自实际导入的完整镜像标签。更新绑定文件或 .env 后重建相应服务。
4. 先将 c1-asr 的 zh、vad、punc 放入同名数据目录。执行 creative/prepare-q1.py 时传入 PLAZA_C1_IMAGE，从校验过的 C1 镜像生成只读脚本。用 creative/check.sh 和 creative/check-occ.sh 进行离线验证，后者需要 PLAZA_WEB_IMAGE。执行器必须先通过原生沙箱自检。应用工厂的三个套接字、SQLPage 和旧版 Baserow 恢复步骤见 [工厂说明](factory/README.md)。运行子清单时显式加 `--env-file /opt/plaza-q1/.env`。
5. 创建 /var/lib/plaza-q1 下的 cache/web、a2-cutout、lianjing/postgres，应用子目录归 1000:1000，0700。单独放入开发机 generated/postgres.env，权限 0600，在新项目启动 lianjing-db 和 lianjing-dns。先试恢复和重启，不启动有真实凭据的业务消费者。
6. 开发机设置 `PLAZA_Q1_HOST` 为已核对指纹的设备当前地址，执行 backup-old.sh --check，随后使用 --stage 和新私有目录逐个备份镜像。窗口开始时用 --finish 和同一目录重新核对 ID、停旧容器、归档目录并核验。备份包含敏感信息。执行 snapshot.py 新目录获取业务快照，复制到盒子 /var/lib/plaza-q1/incoming。禁止复制开发机整个家目录或运行中的数据库文件。
7. 在 /opt/plaza-q1 执行 `bash import.sh --first-import`。只在首次切换时使用，脚本会清理新项目的预演库并验证 PostgreSQL 各表行数。此后两台机器独立写入，不能用源端旧副本覆盖已营业的盒子。

## 启动与验收

在盒子以 root 运行以下命令。旧版 Baserow 已独立恢复时再启动该清单。

```bash
cd /opt/plaza-q1
install -m 755 deploy/arm64/plaza-entry deploy/arm64/plaza-monitor /etc/init.d/
mkdir -p /var/lib/plaza-q1/lan/public
chmod 755 /var/lib/plaza-q1/lan/public
python3 -B -m deploy.arm64.lan --check
# 仅首次安装且确认处在原门店网络时执行。已有登记时保留原文件。
if [ ! -e /var/lib/plaza-q1/lan/monitor/home.json ]; then
    python3 -B -m deploy.arm64.monitor_lan --enroll
fi
docker compose --env-file .env -f deploy/arm64/factory/baserow.yaml up -d --pull never --wait
docker compose --env-file .env -f deploy/arm64/factory/compose.yaml up -d --pull never --wait
docker compose up -d --pull never --wait
docker compose --env-file .env -f deploy/arm64/creative/compose.yaml up -d --pull never --wait
rc-update add plaza-entry default
rc-service plaza-entry start
rc-service plaza-entry status
rc-update add plaza-monitor default
rc-service plaza-monitor start
rc-service plaza-monitor status
```

默认检测 eth0。其他网卡可在 `/etc/conf.d/plaza-entry` 设置 `PLAZA_LAN_INTERFACE`，手工执行 `--check` 时也要设置相同的环境变量。每 5 秒检查一次网线和地址，网卡有唯一可用的私网 IPv4 时启动网关。只有网关就绪后才会更新 `/var/lib/plaza-q1/lan/public/origin`。连接断开、地址不可用或验证失败时撤下分享地址并停止网关。恢复连接会自动重试。监控使用相同网卡，独立于网页入口重试。

### 换网和视频预览

- 正常关机后再断电。在新门店连接网线并开机，从路由器租约表找到盒子当前 IP，手机应与盒子处于同一网段，关闭客户端隔离。确认系统时间正确。云端模型和地图需要外网。整机重启后由厂商服务启动 Docker，使用 `docker info` 核对就绪情况。
- 监控服务从网卡取得当前地址。已登录的浏览器通过工作台协商，再直接连接该地址的 WebRTC 媒体端口（默认 UDP 或 TCP 18189）。WebRTC 信令、分析和本机 RTSP 仍使用回环地址。使用 `/merchant/monitor?scope=all` 查看监控墙。局域网搜索只列出响应 ONVIF 的新候选，其他广场需要授权本机接收。
- 原门店标识保存在 `/var/lib/plaza-q1/lan/monitor/home.json`。系统用网段和默认网关的 MAC 摘要辨别网络，防止同一私网地址在新场地误用旧设备凭据。这个标识无法验证网关真实性。路由器、网段改变或未知时，原有标准设备登记保留并暂停访问。能确认新网络后可以接入当地设备。新设备的授权随登记保存，返回对应网络后恢复。更换路由器需重新核对设备授权。
- 旧的固定机位 RTSP、ONVIF 共享仅在原门店启动，沿用原授权范围。首次迁移生成的文件保留为模板，实际监听地址写在 `/var/lib/plaza-q1/lan/monitor`。米家摄像头仍需能在现场直接访问并校验摄像头身份。仅携带盒子离开原场地时，可演示历史数据，无法远程观看留在原地的摄像头。
- 通过 `rc-service plaza-monitor restart` 应用监控变更。四个受管服务在 `lan-monitor` 配置组内，由 OpenRC 在网卡就绪后单独启动。不要手动用上次的地址重放整个清单。只读检查可以执行 `docker compose --profile lan-monitor ps`。未授权原门店共享时，两个旧共享服务应保持停止。

### 入口检查

确认 Web 的 `CUSTOMER_ORIGIN_FILE` 是 `/run/plaza-lan/origin`。不要再配置优先级更高的 `CUSTOMER_PUBLIC_ORIGIN` 或 `security.customerPublicOrigin`。换址后重新获取分享链接和二维码，已印刷的二维码、已写入的 NFC 和浏览器收藏仍指向旧地址。需要长期张贴时建议给盒子保留 DHCP 租约。

从同网段的另一台电脑执行 `bash deploy/arm64/check-entry.sh 盒子当前IP`，核对顾客首页、广场图片、登录跳转、未登录的权限和内部接口。首次初始化仍按应用的本机认领流程进行。用手机直接访问门店，店员登录后核对自己的门店及分享二维码。若浏览器仍使用之前缓存的域名跳转，使用 `/customer` 或无痕窗口确认。

盒子上可从 `/opt/plaza-q1` 执行 `bash deploy/arm64/check-login.sh ./Caddyfile`。脚本复用现有 Web 和 Caddy 镜像，在隔离网络和空数据库中启动 Chromium，覆盖新浏览器、旧 HTTPS 和旧 HTTP 三种登录状态，验证真实表单、刷新和退出后的权限变化。脚本会核实同一浏览器内的匿名创作会话与工作台登录状态相互独立，还会在临时门店通过“预览接待 → 打字聊”接通并挂断，验证未登录时无法发起或读取预览。测试不连接现场数据库或调用模型。

升级现有 Q1 时，先备份旧配置，对比现场清单、镜像和运行中的任务。保留业务目录、.env 和原证书。仅安装本次变动文件。更换入口配置后执行 `rc-service plaza-entry restart`，首次安装用 `start`。仅在 Web 清单需要更换分享地址配置时执行 `docker compose up -d --no-deps --pull never --wait web`。无需重新导入数据。离线测试可在仓库根目录执行 `python3 -B -m unittest deploy.arm64.test_lan deploy.arm64.test_monitor_lan`。

## 回退

入口单独回退时，先执行 `rc-update del plaza-entry default` 和 `rc-service plaza-entry stop`，恢复配套的网关和 Web 清单，仅重新启动这两个服务。

整套系统回退时，先执行 `rc-update del plaza-monitor default`、`rc-service plaza-monitor stop` 并按上述方式停用网关，再停新创作进程、执行器、工作台、工厂和采集进程，最后停数据库。分别使用以上清单的 stop 命令，保留新数据并另做快照。确认端口和设备已释放。按旧备份 containers.tsv 的第二列取容器 ID，核对对应镜像 ID，先启动旧数据库、DNS 和图服务，再启动连镜、监控、旧执行器及 Web，最后启动旧代理。原容器仍在时无需覆盖目录。回退后新增业务应另行对账。开发机的服务和数据不参与盒子回退。
