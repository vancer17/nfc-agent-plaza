# Docker Compose 部署与迁移

该目录把 Agent Plaza、门店监控媒体栈和可选 B1 隧道交给 Docker Compose 管理。生产主机只拉取 CI 构建好的镜像，不在现场编译；非敏感站点参数放在 YAML，密钥放在权限为 `0600` 的独立文件并通过只读挂载提供。

## 运行前提

- Linux 主机，建议独立 Debian；WSL2 需要安装 Docker Engine 与 Compose v2，并继续保留 WSL 保活机制。
- 媒体、采流、ONVIF 和网关使用 host network，因此 Linux 防火墙应只开放站点配置中声明的端口和网段。
- 配置、SQLite 和运行目录位于 Linux 原生文件系统。不要把数据库放到 Windows `/mnt/c`，也不要单独挂载 WAL 或 SHM 文件。
- 主机用户 UID/GID 与 `deploy/.env` 中 `PLAZA_UID`、`PLAZA_GID` 一致。配置文件必须保持私有权限，程序会拒绝读取宽权限凭据。

## 主机目录

```text
/etc/nfc-agent-plaza/
  config/plaza.yaml
  monitor/site.yaml
  b1/ssh_config
  b1/snapshot.yaml
  secrets/web.env
  secrets/monitor/capture/door.source.json
  secrets/monitor/capture/area.source.json
  secrets/b1/identity
  secrets/b1/known_hosts

/var/lib/nfc-agent-plaza/
  runtime/
  shop-data/
  a2-data/
  b1-data/
  b1-run/
  models/monitor/
  cache/web/
  a2-occ/
  a2-cutout/
```

`runtime` 是 `monitor-config` 生成目录，包含中继口令、监控设备密钥和 ONVIF UUID，不应手工编辑。`secrets/monitor/capture` 只挂载给配置校验和采流容器，其中 `*.source.json` 会被采流进程在 token 刷新后原子更新。

从示例建立主机配置：

```bash
install -d -m 0700 /etc/nfc-agent-plaza/{config,monitor,b1,secrets/monitor/capture,secrets/b1}
install -m 0600 deploy/config/plaza.example.yaml /etc/nfc-agent-plaza/config/plaza.yaml
install -m 0600 deploy/config/monitor.example.yaml /etc/nfc-agent-plaza/monitor/site.yaml
install -m 0600 deploy/config/web.env.example /etc/nfc-agent-plaza/secrets/web.env
install -m 0600 deploy/config/ssh_config.example /etc/nfc-agent-plaza/b1/ssh_config
install -m 0600 deploy/config/b1-snapshot.example.yaml /etc/nfc-agent-plaza/b1/snapshot.yaml
install -m 0600 deploy/.env.example deploy/.env
```

按现场情况填写 `deploy/.env`、两个 YAML、`web.env`、相机来源和 B1 身份。`web.env.example` 中的 `B1_HOST_DATA_FILE`、`B1_HOST_BINDINGS` 等路径在容器内使用 `/var/lib/plaza/b1-data/...`；远端 SSH 身份和主机指纹不得纳入 Git。

## 镜像发布

镜像由 [发布容器镜像](../.github/workflows/images.yml) 的多阶段 Dockerfile 构建并推送到私有仓库。相同步骤可在受控发布环境执行：

```bash
docker buildx build --platform linux/amd64 \
  -f deploy/docker/web.Dockerfile \
  -t "$PLAZA_REGISTRY/plaza-web:$PLAZA_IMAGE_TAG" --push .

docker buildx build --platform linux/amd64 \
  -f deploy/docker/monitor.Dockerfile \
  -t "$PLAZA_REGISTRY/plaza-monitor:$PLAZA_IMAGE_TAG" --push .

docker buildx build --platform linux/amd64 \
  -f deploy/docker/tunnel.Dockerfile \
  -t "$PLAZA_REGISTRY/plaza-tunnel:$PLAZA_IMAGE_TAG" --push .
```

生产主机不执行上述命令。`deploy/compose.yaml` 没有 `build:`，只使用不可变标签。`compose.dev.yaml` 仅供开发机构建，不得与生产文件一起加载。

## 从现有 systemd 部署迁移

迁移会复制数据、模型、采流来源与 B1 凭据，并根据现有 `monitor-live` 文件生成新的站点 YAML。脚本不会停止服务；当前 systemd 栈仍可继续使用。

1. 备份数据库、模型、`monitor-live` 与 B1 凭据，确认备份包含 SQLite 的 WAL 状态。
2. 在维护窗口停止 `plaza-live.target` 与 `plaza-b1-tunnel.service`。
3. 准备 B1 隧道的 `ssh_config`、身份文件、`known_hosts` 和快照桥配置，然后执行：

```bash
.venv/bin/python scripts/deploy/migrate_from_systemd.py \
  --identity /secure/path/b1_identity \
  --known-hosts "$HOME/.local/share/nfc-agent-plaza/monitor-live/b1/known_hosts" \
  --ssh-config /secure/path/ssh_config \
  --snapshot-config /secure/path/snapshot.yaml
```

脚本拒绝在 `plaza-live-web.service` 运行时复制数据库，除非显式给出 `--force-live`。一般情况下不要使用该参数。迁移完成后核对 `site.yaml` 中的网卡地址、允许读者、机位和 ONVIF 设备，核对 `web.env` 中容器内 B1 路径。

4. 拉取镜像、渲染配置并启动：

```bash
.venv/bin/python scripts/deploy/apply.py --profile b1
.venv/bin/python scripts/deploy/verify.py
```

不使用 B1 时省略 `--profile b1`。WSL 宿主需要通过 `127.0.0.1:8554` 取流时追加 `--profile wsl`，并在 `deploy/.env` 设置 `PLAZA_LAN_ADDRESS`。

5. 检查 `docker compose --env-file deploy/.env -f deploy/compose.yaml logs`、工作台预览、转码、视觉统计、局域网 RTSP、ONVIF 和 B1 隧道。全部通过后再禁用原 systemd unit、socket 与 Windows WSL 任务。

回滚时先 `docker compose --env-file deploy/.env -f deploy/compose.yaml down`（不要加 `-v`），恢复迁移前备份并重新启用原 systemd。不得让两套栈同时写同一数据库或绑定同一端口。

## 配置变更

- 修改机位、端口、帧率或局域网范围：编辑 `/etc/nfc-agent-plaza/monitor/site.yaml`，再执行 `scripts/deploy/apply.py`。渲染器会保留设备密钥、内部口令和 ONVIF UUID。
- 修改模型、网关端口或公开站点：编辑 `plaza.yaml` 后重建 `web`、`monitor-gateway`、`monitor-vision`；不需要重新发布镜像。
- 修改 API Key 或 Token：更新只读挂载的 `web.env`，重建 `web`。
- 修改代码：由 CI 发布新镜像标签，更新 `deploy/.env` 的 `PLAZA_IMAGE_TAG`，在现场只执行拉取与重建。

## 服务边界

`web` 保留当前 Next.js 内嵌后台任务；`monitor-encoder` 在一个容器内监督各通道独立子进程，新增机位只改站点 YAML。`b1-tunnel` 和 `b1-snapshot` 是可选的 `b1` profile。QwenPaw-Data、DataBridge、远端 Host 和外部模型服务不由本 Compose 管理。
