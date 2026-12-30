# AI 应用工厂

登录工作台，在「Agent 应用」中进入 [AI 应用工厂](/agents/app-factory)。先选一家店，描述要做的事，例如「做个三间琴房的预约簿，按小时登记，同一间不能重复预约」。也可以点加号拍照、上传文件，通过文字补充规则。示例提供起点，生成范围覆盖多表登记、查询、状态流转和汇总。

## 新建和使用应用

- 关闭页面后，已受理的任务继续运行。首次最多 12 分钟和 30 次模型请求，续改最多 8 分钟和 20 次。失败可重试或补充要求。临时材料过期时需重新上传。
- 每次最多 4 个附件，合计 8 MiB。支持 JPEG、PNG、WebP、单工作表 XLSX、CSV、TXT、MD、带文字的 PDF 和 DOCX。XLSX 提取 2 至 16 列的列名、类型和选项，CSV 提取表头，文本材料合计上限 16000 字。图片和必要正文发送给配置的模型，请先遮盖隐私。素材用于理解业务结构，正式库首次启用时为空。
- 开发时由 Codex 在独立环境编写 SQLPage 项目。系统使用 Chromium 打开桌面和手机视图、提交表单并读回试用记录。启用前请用虚构数据试一遍实际流程，尤其核对金额、冲突、库存和重复提交。通过自动检查仍可能有业务错误。
- 点击「启用应用」后，本店经营者可以从侧栏「我的应用」直接打开正式版。首次启用和更新均须主动确认。停用后入口消失，旧页面不能再提交，数据保留。日常读写只需广场和本机运行服务。
- 继续对话时，试用环境与营业库分离。可以撤销上一次草稿修改。确认更新时短暂停止该应用写入，复制此时最新的正式库，应用增量迁移并核对首页，成功后切换版本。失败保留原入口。暂不支持破坏性迁移、自定义脚本、员工授权、顾客公开访问、支付和外部通知。

## 新版部署

使用 GitHub Actions 的「发布容器镜像」选择 `factory` 范围，校验并预加载同一版本的 Web、执行和 SQLPage 镜像。使用支持 Landlock、seccomp 和非特权用户命名空间的 Linux amd64 环境。先按下方「通用模型和执行环境」配置工厂专用执行进程。只有保留旧应用时才需配置 [Baserow](app-factory-baserow.md)。

```sh
export FACTORY_SQL_IMAGE=镜像仓库/plaza-sqlpage:提交编号
export FACTORY_WEB_IMAGE=镜像仓库/plaza-web:提交编号
export FACTORY_SQL_RUN_DIR=/var/lib/nfc-agent-plaza/app-factory/sql-run
export FACTORY_SQL_DATA_DIR=/var/lib/nfc-agent-plaza/app-factory/sql-data
export FACTORY_BROWSER_DIR=/var/lib/nfc-agent-plaza/app-factory/browser-run
install -d -m 0700 -o 1000 -g 1000 "$FACTORY_SQL_RUN_DIR" "$FACTORY_SQL_DATA_DIR" "$FACTORY_BROWSER_DIR"
docker compose -f deploy/app-factory/runtime.yaml up -d --no-build --pull never --wait
docker compose -f deploy/app-factory/browser.yaml up -d --no-build --pull never --wait
```

另外将 `FACTORY_SQL_RUN_DIR` 和 `FACTORY_BROWSER_DIR` 两个目录分别只读挂载到 Web 的 `/run/factory-sql` 和 `/run/factory-browser`。只为 Web 设置以下环境变量。生成权限按门店编号以逗号分隔，留空关闭新建和续改，`*` 开放到所有门店。正式版仍按登录身份和门店核验。

```dotenv
FACTORY_SQL_SOCKET=/run/factory-sql/control.sock
FACTORY_BROWSER_SOCKET=/run/factory-browser/control.sock
FACTORY_SQL_SHOPS=门店编号
```

- 运行容器独占 `FACTORY_SQL_DATA_DIR`，不向 Web、浏览器或执行容器提供该目录。SQLPage 按应用版本唤醒，最多 5 个进程，空闲约 90 秒后回收。平台只转发项目内无脚本页面，表单提交校验登录会话、版本及一次性令牌。
- 停止新建和写入，等待任务结束，再配套备份门店库和运行数据目录。恢复时应同时恢复两者与兼容版本的镜像。回退开发功能可先清空生成名单并保留运行服务。目录存在新版项目后，直接换回只支持旧版的 Web 会使新版应用不可用。
- 本地测试可运行 `npx vitest run src/server/app-factory src/components/app-factory`。真实联调请使用独立的空白运行目录，设置 `FACTORY_TEST_SQL_SOCKET` 和 `FACTORY_TEST_BROWSER_SOCKET` 后再运行。运行服务测试使用 `SQLPAGE_TEST_BINARY=/绝对路径/sqlpage python3 -B -m unittest discover -s deploy/app-factory/runtime`。

## 通用模型和执行环境

1. 在工厂私有环境文件中添加模型配置。内置模板和已启用应用的日常读写只需数据服务。工厂不会自动读取其他 Agent 的凭据。

```dotenv
FACTORY_RESPONSES_API_KEY=替换为支持视觉和工具的模型密钥
FACTORY_RESPONSES_URL=https://dashscope.aliyuncs.com/compatible-mode/v1
FACTORY_RESPONSES_MODEL=qwen3.5-plus
```

2. 共用 Web 容器使用专用执行进程。按部署文档预置 B1 执行镜像的 AppArmor 和 seccomp 策略。使用同一提交构建的 Web 和执行镜像，后者含固定版本的原生程序和工厂入口。执行以下命令时将镜像引用、策略路径和运行目录换成实际值。

```sh
export FACTORY_WORKER_IMAGE=镜像仓库/plaza-b1-worker:提交编号
export FACTORY_SECCOMP=/etc/plaza/b1-worker-seccomp.json
export FACTORY_RUN_DIR=/var/lib/nfc-agent-plaza/app-factory/run
install -d -m 0700 -o 1000 -g 1000 "$FACTORY_RUN_DIR"
docker compose -f deploy/app-factory/sandbox.yaml up -d --wait
```

3. 配置执行进程需要的两处 Web 挂载。将上述目录读写挂到 `/run/factory`，将工厂私有文件只读挂到 `/run/secrets/app-factory.env`。在文件内设置 `FACTORY_SANDBOX_DIR=/run/factory`，在 Web 的 Node 命令中紧跟 `node` 增加 `--env-file=/run/secrets/app-factory.env`，保留原有预加载参数。Web 通过套接字收发原生协议并逐次校验模型请求。执行容器无外网、门店库和服务凭据，勿将上述私有文件传给它。更新时保留各持久卷。

直接运行 Node.js 24 时，可在支持非特权用户命名空间且安装 bubblewrap、systemd-socket-activate、systemd-socket-proxyd 的 Linux 主机配置 `FACTORY_CODEX_BINARY` 为原生 Codex 绝对路径。此方式无需设置套接字目录。配置了目录时，断连会终止当轮调用，不会改用本机程序。

## 旧版 Baserow 应用

存量应用沿用原有引擎和权限，数据不自动迁移或双写。保留[专用工作区](app-factory-baserow.md)与 Web 凭据后可在同一目录访问。以下说明仅适用于旧版。

- 洗护工单可以启用，入口在「我的应用」中。正式应用只允许本店经营者使用。草稿中的店员、顾客视角供经营者检查展示效果，不构成身份授权、顾客查单链接或 NFC 服务。
- 寄养与预约可以实际搭建、增改样例、继续对话和试用检查。未开放真实预约、支付、通知和正式发布。
- 支持单张 JPEG、PNG、WebP 及单工作表 XLSX，最大 8 MiB。照片去除元数据后发送到配置的视觉模型，优先使用空白单据或遮住个人信息。表格首行需有 2 至 16 个不同的列名，仅提取列名、类型和下拉选项，含公式或宏的文件需先整理。不会导入订单正文。原件不写入应用目录。
- 核对时可以改应用名称、字段名称、进度选项并移除非核心字段。生成后通过对话追加选填字段、改名或收紧可见范围。已有单号、字段类型和进度定义保持稳定。删除字段、改必填性和重新解释旧记录需要单独的数据迁移。
- 试用区会写入虚构样例。发布检查会写入临时检查单、修改进度、重新读取并删除检查单，核对样例总数和第一页的原字段。失败时可以重新同步绑定并复测。永久性错误需要管理员检查工作区和凭据。检查通过后仍需点击确认发布。
- 首次启用创建空正式表。后续只增量更新。回退仅切换上一版的页面字段，保留多出来的列和值。停用关闭正式入口，既有草稿和业务数据保留。重新启用须再次检查。经营者在同一门店可通过稳定的 `?shop=<门店编号>#app/<应用编号>/live` 地址返回。

### 旧版实现和运维

- 单次 App Server 临时线程只收到当次材料、应用结构和必要的近期对话。模型用原生工具提交字段差异或提出澄清问题。工厂用校验后的模板生成固定表单、列表、详情与状态写入，Baserow MCP 仅执行建表和追加字段。工作区 ID、发布、角色和真实业务行都不属于生成工具的输入。
- 目录、版本与任务保存在工作台门店库。每次进入和执行时按经营者、门店、应用核验。初次材料识别随请求取消；已受理的搭建、修改、检查及发布由服务启动时的队列托管。关闭页面后可从目录恢复。执行中断、租约过期或上游拒绝时保留原版本并显式重试，不静默重复模型请求。
- 单个应用的验证和版本切换串行，状态变更携带原版本号。队列最多同时处理两项，同一经营者至多一项。首次启用不会复制草稿订单。业务写入由服务端校验、保存并独立回读。若请求中断或回读失败，先按单号核对列表，避免重复登记。
- 离线回归使用 `npx vitest run src/server/app-factory src/components/app-factory`。真实存储集成需按独立存储文档显式选择一次性测试库。浏览器验证建议从单据上传走到实际登记，修改旧单状态后追加取件日期和柜号，检查顾客视角隐藏内部字段，再发布并验证正式表为空。升级后回退，确认旧记录仍可读取。
