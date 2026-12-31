# Q1 应用工厂

## 新建与运行应用

使用预构建的 ARM64 镜像，分别设置 `FACTORY_SQL_IMAGE`、`FACTORY_WEB_IMAGE`、`FACTORY_WORKER_IMAGE`。运行服务使用 SQLPage 0.48.0，浏览器和工厂沙箱与同版 Web、B1 执行服务共用镜像，容器相互独立。

```bash
cd /opt/plaza-q1
export FACTORY_DIR=/var/lib/plaza-q1/app-factory
install -d -o 1000 -g 1000 -m 0700 "$FACTORY_DIR"/{sql-run,sql-data,browser-run,run}
docker compose -f deploy/arm64/factory/compose.yaml up -d --no-build --pull never --wait
```

Web 按下表挂载。模型提供方、密钥和允许生成应用的门店用工厂自己的私有环境文件，仅交给 Web。授权范围和备份方法见[应用工厂](../../../docs/app-factory.md)。

| 宿主子目录 | Web 路径 | 权限 | Web 环境变量 |
| --- | --- | --- | --- |
| sql-run | /run/factory-sql | 只读 | FACTORY_SQL_SOCKET=/run/factory-sql/control.sock |
| browser-run | /run/factory-browser | 只读 | FACTORY_BROWSER_SOCKET=/run/factory-browser/control.sock |
| run | /run/factory | 读写 | FACTORY_SANDBOX_DIR=/run/factory |

`sql-data` 仅供运行服务使用。迁移前暂停应用写入并等待任务结束，门店数据库和这个目录应配套备份与恢复。若此前已有项目，保留版本目录和原有权限，不复制临时套接字。

Q1 的旧内核没有 Landlock。每个应用版本通过 bubblewrap 建立独立的用户、进程、网络和挂载命名空间，只映射 SQLPage 及其依赖、只读的项目页面和可写的本版数据目录。应用的 seccomp 过滤器在挂载结束后加载。运行服务和工厂沙箱需要 `deploy/config/b1-worker-seccomp-arm64.json`，可用 `FACTORY_SECCOMP` 指定适配文件的绝对路径。任一步隔离失败都会终止启动。

## 旧版 Baserow

仅在需要旧版应用时单独启动。Baserow 工作区、专用身份和模型环境文件分开保管。首次迁移在来源主机执行下列命令。备份目录必须尚不存在，默认读取 `plaza-factory-baserow-1`，第二个参数可以指定其他来源容器。

```bash
deploy/arm64/factory/archive-baserow.sh /私有路径/baserow
deploy/arm64/factory/restore-baserow.sh /私有路径/baserow
```

第一条命令导出业务库、PostgreSQL 全局角色及站点文件。数据库使用事务快照，站点文件单独归档，迁移窗口内应暂停业务写入。第二条命令在支持 System V IPC 的主机用同版本镜像做一次性恢复验证，增加 `--new-volume` 可保留新卷。备份包含站点密钥与用户认证材料，目录须保持 0700，经安全通道整体传输，禁止上传到公开仓库。

Q1 需预先离线导入官方 Baserow 3.0.2 ARM64 镜像，并在 `/opt/plaza-q1` 放置已验证的 `pg-shmem.so` 和 `pg-preload`。适配库仅挂到该容器内。将备份原样放入 `/etc/plaza-q1/baserow`，在 Q1 上以管理员身份运行。

```bash
cd /opt/plaza-q1
deploy/arm64/factory/restore-baserow.sh /etc/plaza-q1/baserow --q1
docker compose -f deploy/arm64/factory/baserow.yaml up -d --pull never --no-build --wait
curl --fail http://127.0.0.1:18965/api/_health/
```

恢复命令要求 `/var/lib/plaza-q1/baserow` 尚不存在。恢复完成后，正常启停只用 Compose。仅开放本机回环端口，不接入顾客或管理代理，Web 使用原工作区对应的专用凭据。无需常驻时执行 `docker compose -f deploy/arm64/factory/baserow.yaml stop`，保留业务库、站点文件和独立备份。
