# 在 Q1 上交付 Agent 广场

这套清单对应已有一套旧广场的 Q1。两套服务各用自己的 Docker 项目和数据目录。新系统只在门店网卡开放顾客入口，管理工作台监听盒子的 127.0.0.1 端口 3189。

## 先确认现场条件

- Q1 使用 Alpine、OpenRC、Docker Compose 和 ARM64。先登记 SSH 主机指纹，核对设备、网卡、固定租约与门店 DNS。替换清单中的站点地址时，同步检查 Caddy、工作台分享地址和监控绑定。复制站点会话时保留密钥，ONVIF 广播标识按设备派生，以便开发机继续运行。
- 现场需保留旧项目对应的连镜、监控、PostgreSQL 和 DNS 镜像。先确认版本、二进制来源和镜像标识。将已验证的 pg-preload 与 pg-shmem.so 复制到 /opt/plaza-q1，由 root 所有，权限 0644。该兼容层只处理 PostgreSQL 的小型共享内存头，数据卷另有排他锁。更换内核或 PostgreSQL 大版本前重新验收。
- 在复制密钥前检查厂商 Docker 端口。将 plaza-guard 和 plaza-limits 安装为 /etc/init.d 下的 OpenRC 服务，按 0755 赋权，用 rc-update add 加入 boot，首次手动 start。前者只限制门店网卡上的 2375，后者在混合 cgroup 的 unified 层级配置进程上限。核对 IPv4 和 IPv6 规则、各组 pids.current 和 pids.max。新安装的机器务必检查启动顺序。
- 先核算 Docker 数据盘可用容量，给离线导入、视频中间文件和回滚留空间。备份写到开发机的私有目录。不要清理云手机、旧容器或旧镜像。

## 准备版本和数据

1. 通过发布镜像工作流依次选择 arm-core、arm-sqlpage 和 arm-creative。核对每个 Actions 产物的摘要，解包后执行 `sha256sum -c image.sha256`。Web、B1、SQLPage、C1 通过 docker load 导入。剪辑引擎是目录归档，解压到 /var/lib/plaza-q1/a2-occ，确保用户 1000 可以只读访问及执行。开发机也可用 creative/prepare-occ.sh 从同一锁文件导出，其中 OCC_SOURCE 指向含上游固定提交的仓库，RUNNER_TEMP 指向专用工作目录。
2. Caddy 使用官方 2.11.2-alpine 的 ARM64 构建。源清单摘要为 `sha256:834468128c7696cec0ceea6172f7d692daf645ae51983ca76e39da54a97c570d`。离线加载后核对镜像 ID 为 `sha256:b6e5d14867528ed7ac3dbcea6e8d99be33be0e41d34ada04cab1a7587360810d`。在 /etc/plaza-q1/tls 放 fullchain.pem 和 privkey.pem，目录归 root、0700，文件 0600。核对域名、证书链、有效期和公私钥匹配。使用手动证书时，续期后需重启 gateway 并复查。
3. 在开发机执行 `bash deploy/arm64/bundle.sh 新目录`，将生成文件按原层级复制到 /opt/plaza-q1。应用用户需可读挂到容器内的文件。只在现场的 .env 里设置 FACTORY_WEB_IMAGE、FACTORY_WORKER_IMAGE、FACTORY_SQL_IMAGE、PLAZA_C1_IMAGE，填入各自实际导入的完整镜像标签。更新绑定文件或 .env 后重建相应服务。
4. 先将 c1-asr 的 zh、vad、punc 放入同名数据目录。执行 creative/prepare-q1.py 时传入 PLAZA_C1_IMAGE，从校验过的 C1 镜像生成只读脚本。用 creative/check.sh 和 creative/check-occ.sh 进行离线验证，后者需要 PLAZA_WEB_IMAGE。执行器必须先通过原生沙箱自检。应用工厂的三个套接字、SQLPage 和旧版 Baserow 恢复步骤见 [工厂说明](factory/README.md)。运行子清单时显式加 `--env-file /opt/plaza-q1/.env`。
5. 创建 /var/lib/plaza-q1 下的 cache/web、a2-cutout、lianjing/postgres，应用子目录归 1000:1000，0700。单独放入开发机 generated/postgres.env，权限 0600，在新项目启动 lianjing-db 和 lianjing-dns。先试恢复和重启，不启动有真实凭据的业务消费者。
6. 开发机执行 backup-old.sh --check，随后使用 --stage 和新私有目录逐个备份镜像。窗口开始时用 --finish 和同一目录重新核对 ID、停旧容器、归档目录并核验。备份包含敏感信息。执行 snapshot.py 新目录获取业务快照，复制到盒子 /var/lib/plaza-q1/incoming。禁止复制开发机整个家目录或运行中的数据库文件。
7. 在 /opt/plaza-q1 执行 `bash import.sh --first-import`。只在首次切换时使用，脚本会清理新项目的预演库并验证 PostgreSQL 各表行数。此后两台机器独立写入，不能用源端旧副本覆盖已营业的盒子。

## 启动与验收

在盒子以 root 运行以下命令。旧版 Baserow 已独立恢复时再启动该清单。

```bash
cd /opt/plaza-q1
docker compose --env-file .env -f deploy/arm64/factory/baserow.yaml up -d --pull never --wait
docker compose --env-file .env -f deploy/arm64/factory/compose.yaml up -d --pull never --wait
docker compose up -d --pull never --wait
docker compose --env-file .env -f deploy/arm64/creative/compose.yaml up -d --pull never --wait
docker compose -f compose.https.yaml up -d --pull never --wait
```

在门店网段执行 check-entry.sh。该脚本显式连接盒子的 IP，还要确认实际使用的手机 DNS 正常、页面显示门店、分享二维码能重新打开、麦克风可授权。管理电脑可用 SSH 本地转发。厂商默认关闭转发时，按 sshd-workspace.conf.example 限定管理机、设备和用户，用 sshd -t 和 sshd -T 验证允许及拒绝的来源后再重载。不要把管理接口开放给顾客网段。

## 回退

先关新网关，再停新创作进程、执行器、工作台、工厂和采集进程，最后停数据库。分别使用以上清单的 stop 命令，保留新数据并另做快照。确认端口和设备已释放。按旧备份 containers.tsv 的第二列取容器 ID，核对对应镜像 ID，先启动旧数据库、DNS 和图服务，再启动连镜、监控、旧执行器及 Web，最后启动旧代理。原容器仍在时无需覆盖目录。回退后新增业务应另行对账。开发机的服务和数据不参与盒子回退。
