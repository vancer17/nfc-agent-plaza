# AI 应用工厂的独立 Baserow 存储

工厂使用独立 Baserow 3.0.2。工作台展示受控表单、列表与详情，广场服务端校验当前经营者、门店和应用版本。Baserow 原生发布的数据源可经独立域名访问，不继承工作台的身份和行范围。请勿把编辑器、原生发布地址、文件端点或 MCP 端点公开给商户。

## 启动存储

在运行广场 Web 的主机上使用仓库中的独立编排。Web 需要能访问宿主机回环地址。现有 Web 使用主机网络。不要把服务端口改为监听所有地址。

```sh
docker compose -f deploy/app-factory/compose.yaml up -d --wait --wait-timeout 720
curl --noproxy '*' --fail --max-time 5 http://127.0.0.1:18965/api/_health/
```

首次启动会执行数据库迁移，需要几分钟。健康检查返回 `OK` 后，在主机的浏览器打开 `http://127.0.0.1:18965`。先完成站点管理员注册并妥善保管此账号，再单独注册一个普通账号专供工厂使用。该账号须可通过邮箱和密码调用 Baserow 的令牌接口。不要邀请它加入其他工作区或把它用于人工编辑。开户完成后关闭站点的自助注册。

## 开通专用工作区

使用 Node.js 24 和已按锁文件安装依赖的仓库执行初始化。新建一个仓库外的私有文件，例如 `$HOME/.plaza-private/app-factory.env`，目录权限 0700，文件权限 0600。用编辑器录入以下三项。密码应为独立随机值，包含特殊字符时遵循 Node.js 环境文件的引号规则。

```dotenv
FACTORY_BASEROW_URL=http://127.0.0.1:18965
FACTORY_BASEROW_EMAIL=替换为工厂普通账号邮箱
FACTORY_BASEROW_PASSWORD=替换为工厂普通账号密码
```

```sh
node deploy/app-factory/setup.mts "$HOME/.plaza-private/app-factory.env"
```

此命令拒绝管理员账号。它使用保留名 `Agent Plaza Factory` 创建独立工作区和空数据库，把专用 MCP 端点的工具限制为 `create_tables` 和 `create_fields`，校验后向指定文件追加 `FACTORY_BASEROW_DATABASE_ID` 和 `FACTORY_BASEROW_MCP_KEY`。不要预先用此保留名存放其他数据。初始化中途断开时，可用原输入文件重跑。若文件已经含有后两项，命令将拒绝覆盖。

将这五项环境变量只注入目标 Web 进程，并按应用工厂的模型配置另行接入对话能力。初始化不会重启 Web，也不会自动修改主编排或已有部署。现有站点未配置存储时隐藏工厂入口。连接服务的密码、MCP 密钥及环境文件均不得进入前端、模型输入、镜像或 Git 仓库。

## 数据、版本和恢复

- 一个工厂工作区对应一个独立数据库。每个应用以其 UUID 派生专属草稿表和正式表。模型不能选择表、工作区、凭据或调用原始 SQL。
- 服务器用原生 MCP 同步表、追加字段，用专用普通账户的短期 JWT 核对字段、设置单号唯一约束并读写记录。两个认证途径拥有不同权限，普通账户仍能访问专属工作区内的全部工单。浏览器只能通过广场按门店授权的业务接口操作。
- 首发只建立空正式表。兼容升级复用正式表和已绑定的物理列，回退只切换字段投影，保留已填写的数据。不要在 Baserow 后台手动删列、重建同名表、移除唯一约束或重命名工作区中的对象。
- 备份和恢复需同时考虑广场的门店数据目录、工厂私有环境文件、此独立 Compose 项目的 `data` 卷。先停止工厂写入，再按同一时间点备份或恢复元数据和存储。单独恢复任意一侧，可能造成表或列标识不匹配。不要执行 `docker compose down -v` 清理持久化业务数据。
- 更新、轮换凭据后，先在一次性测试库复测建表、增量变更、同单号并发写、试用与正式隔离、发布和回退。测试会留下专属的虚构订单表。显式指定一份独立测试环境文件，禁止使用营业库。

```sh
FACTORY_INTEGRATION=1 node --env-file="$HOME/.plaza-private/factory-test.env" \
  node_modules/vitest/vitest.mjs run \
  src/server/app-factory/baserow.integration.test.ts \
  src/server/app-factory/publish.integration.test.ts
```
