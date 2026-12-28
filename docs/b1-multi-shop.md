# 经营诊断执行服务与数据范围

## 安装与启动

工作台和执行服务使用 Node.js 24。执行服务在独立的 Linux 运行环境启动，需要可用的用户命名空间、`/usr/bin/bwrap`、`/usr/bin/systemd-socket-activate`、`/usr/lib/systemd/systemd-socket-proxyd` 以及 Codex 0.180.0 原生可执行文件。版本和实验性隔离协议在握手时校验。升级前应先通过本地联调。

1. 工作台和执行服务分别安全注入同一份 `B1_WORKER_TOKEN`。可用 `openssl rand -hex 32` 生成。不要放入浏览器变量、项目配置文件或共享日志。工作台缺少此密钥时关闭问答入口。
2. 仅在执行服务注入以下环境变量。服务地址必须使用 HTTPS，回环地址允许 HTTP。执行服务无需访问工作台的数据库、原始上传目录或原生 Host 凭据。
3. 从已安装依赖的仓库根目录分别启动工作台和 `npm run b1:worker`。工作台可使用 `npm run dev` 或预构建产物配合 `npm start`。执行进程从服务环境读取配置，不自动加载工作台的 `.env.local`。
4. 将 `/api/internal/b1/execution` 和 `/api/b1/store-tools` 限制在受控网络。执行服务可访问上述路径和可信的模型地址。浏览器使用登录态访问经营诊断 API，订阅 SSE 的代理需关闭缓冲。单轮会话的原生子进程只可通过本轮套接字使用模型代理。

| 执行服务环境变量 | 含义 |
| --- | --- |
| `B1_EXECUTION_URL` | 工作台内部源站，例如 `http://127.0.0.1:3000`，不含路径、凭据或查询参数 |
| `B1_CODEX_BINARY` | 固定版本的原生 Codex 二进制文件绝对路径，不能使用 npm 启动脚本 |
| `B1_WORKER_CONCURRENCY` | 单个执行进程的并发槽数，范围 1 到 4，默认 2 |
| `B1_RESPONSES_URL` | 支持流式 Responses 和工具回传的模型 API 基址，例如 `https://dashscope.aliyuncs.com/compatible-mode/v1`，服务追加 `/responses` |
| `B1_RESPONSES_MODEL` | 明确选择已验证的模型，例如 `qwen3.5-plus` |
| `B1_RESPONSES_API_KEY` | 模型访问密钥，仅在执行进程的请求代理中使用 |

无需外部模型即可核对进程启动、工具隔离、事件回传和取消。以下命令使用临时业务库、本机模拟的 Responses 事件流和真实的隔离子进程。

```sh
B1_CODEX_BINARY=/opt/codex/0.180.0/codex npm test -- src/server/b1/app-server.test.ts src/server/b1/executor.test.ts src/server/b1/chat-runs.test.ts src/server/b1/dataset.test.ts src/server/b1/document-text.test.ts
```

## 会话与执行

工作台在受理时按登录账号重新核验单店归属或完整的跨店集合。会话固定统计周期和截止时间。门店增减后旧集合停止授权，刷新后可在新范围提问。单个经营者最多同时执行一轮，全局最多四轮。执行服务通过长轮询领取任务，领取前排队时限为两分钟。每轮使用独立临时线程，执行时限 150 秒，15 秒租约由执行服务续期。

浏览器用原请求编号对账，通过事件序号恢复订阅。断线不会重发问题。模型请求发出前租约失效可以重新领取。已登记派发后发生失租则保留已有内容，经营者可核对后另行提问。主动停止立即撤销工具权限。追问结束本轮并保留 24 小时的待答事项。补充或跳过会创建新轮次，旧工具凭证始终失效。

## 经营工具的读取范围

工作台从本轮授权生成 MCP 工具目录，每轮最多接受 12 次工具调用。首次经营查询在独立进程导出临时只读快照，随后复用同一个版本。工作台需要能从仓库根目录加载 `scripts/b1-host-policy/export_snapshot.mjs` 及依赖，并能写入 `SHOP_DATA_DIR/b1-runs`。执行服务下次轮询时工作台回收失效快照。每次工具调用重新核查经营者、范围、尝试代次及租约，结束时删除临时回执内容。

| 本轮授权 | 可查内容 | 限制 |
| --- | --- | --- |
| 单店常规 | 本店经营快照、共享及本会话资料、可见笔记、地图、照片、评价 | 新的视觉识别仅可用于经营者明确选入本轮的照片。未主动选中的笔记只提供最新可见版 |
| 仅用选中文件 | 本轮清单中的确定版本和派生结果，含同版已有照片识别结果 | 不查门店、地图、其他文件、历史结论或笔记索引，不发起新的视觉识别 |
| 所有门店 | 授权门店集合的经营数据，分店核算 | 不提供资料空间、位置、地图、照片或笔记 |

资料范围由服务端绑定，追问无法扩大原授权。单店常规模式下可用上一轮实读的至多三张工作表的名称和原件版本解析指代。新轮次要重新打开原件，不能直接使用旧的临时编号。跨店不开放补录、笔记写入或报告生成。仅用选中文件时可就本轮获准的计算结果制作报告。

### 资料与计算

- `search_workspace` 按标题或笔记关键词返回至多 10 份可见资料。常规单店明确检索笔记时可补充 ReMe 匹配，业务库核对版本。检索与打开文件分开记录。
- `open_workspace_file` 接受资料版本编号。CSV 与 XLSX 只返回目录、行列、解析缺口和各个有效页的 `datasetId`。表头须填写且不重复。单文件最多 32 页、30 万个单元格，每页最多 2 万行数据、64 列。展开上限 48 MiB，解析后各页总计上限 16 MiB。公式、合并及错误单元格所在页不能计算。超限拒绝整份工作簿。
- `describe_dataset` 按整页统计类型和缺失数，附最多三行短样本。计数、求和、平均值和比例交给 `aggregate_dataset`。两期变化使用 `compare_periods`，默认取会话窗口，也可提供等长且不重叠的两期。北京时间窗口含起点、不含终点，只有日期的原件只计完整自然日。
- 结构化参数只接受已授权的页和列编号。最多两个分组维度，默认显示 20 组，上限 30 组。固定查询使用本地 AVA 和 DuckDB，聚合不调用额外统计模型。总计使用所有有效记录，分子分母各自求和，零分母为未知。若按状态计比率，需要显式声明命中值和去重键，同一键出现冲突时拒绝计算。
- 正文每次至多 3,500 个 UTF-16 代码单元，可按 `nextOffset` 续读。UTF-8 文本最多检查 500,000 字节，PDF 最多检查 100 页，PDF 与 DOCX 最多提取 500,000 个代码单元。PDF 仅读文字层，DOCX 仅读正文，未读取的范围会随回执提示。不能提取文字时仍可回看原件。
- `get_analysis_method` 按需返回[增长](../scripts/b1-field-tools/methods/b1-growth-pulse/SKILL.md)或[口碑](../scripts/b1-field-tools/methods/b1-review-reputation/SKILL.md)方法。[上游与许可](../scripts/b1-field-tools/methods/UPSTREAM)随仓库保留。方法不提供真实经营数据。
- `read_review_samples` 支持按页签、来源、日期、关键词和原文引用筛选，单页评价表最多 5,000 行。仅附件时不使用店名过滤。`inspect_field_photo` 可复用同一版本识别结果。周边调查、地点详情和步行比较仅使用授权位置、经营者明确提供的地名或同轮地图回执。商业地点扩展字段只供当轮查看。地图、视觉服务配置见[现场资料服务](../README.md#门店位置与既有-b1-工具)。

统计工具返回 `status`、`data`、`coverage`、`limitations`、`sourceRefs`、`resultId` 与 `truncated`。同轮同口径查询复用结果，读取和命中缓存都要重新鉴权。单份回执最多 32 KiB。工作台把来源、口径版本、参数及结果绑定到业务轮次，`cite_sources` 只能标注本轮实读原件和可用结果。目录或正文里出现的名称均不产生引用。引用统计结果会同时标记原件。工作表临时编号随运行结束失效，执行服务轮询时工作台回收临时目录。删除业务会话会同时移除它的结果和私有依据。

运行时工作台还须保留 `src/server/b1/dataset-worker.ts` 及其依赖、`scripts/b1-worker/extract-document.mts` 和分析方法文件。表格处理、文档解析各自使用限时的本地子进程，单次最多 12 秒。工作台需要可写临时目录，模型和执行服务均不接收原件路径。

### 写入与报告交付

- 经营补录随问题一起受理。使用会话的两期窗口，保留统计范围、指标、单位及估算标记，空白和零分开存放。每轮最多填报 40 个指标。默认只作为本轮依据和历史回执。勾选保存后只更新本店相同窗口、范围、指标中已填写的期次，后续分析失败不撤销已经确认的填报。相同请求编号重送只返回原受理记录。
- `propose_operating_note` 只提出待确认草案。经营者从当前登录会话核对本轮原话、目标、版本和拟保存文本，在 24 小时内确认或拒绝。更正只接受本轮实际打开的本店最新笔记，提交时再次检查版本。重复确认返回同一笔记。拒绝、过期、停止或版本冲突后不能写入。提案和分析分别保留结果。
- 自动整理默认关闭。试点门店按 `scripts/b1-memory/install.sh` 配置 ReMe，工作台使用 `B1_REME_SHOP_ID` 和 `B1_REME_PORT`。开启当前会话的开关后，仍需逐轮填写授权原话。只有正常完成的轮次可交给独立整理槽处理。仅附件、跳过和仅本轮补录不能授权整理。关闭开关撤销未提交任务，发布前重新核对授权与来源。未发布的提炼候选不参与召回，自动整理不改写既有版本。
- `generate_report` 接受标题和至多六个不同的本轮结果编号，可选择表格或条形图并附文字建议。数值、统计口径和明细来自业务回执。每轮只登记一份主报告，正常完成的正文与文件共用同源摘要。同名新报告另分版本。PDF、Word 由工作台使用本机 Chromium 对静态 HTML 按需离线导出，运行环境须有中文字体。没有真实明细时不提供 Excel。
- 报告及明细默认归本会话。资料空间可逐份保存至本店。删除会话保留明确保存的成果，私有附件不会因共享报告而开放。缺件时通过报告卡请求 `POST /api/merchant/shops/[id]/diagnosis/chat/report/repair`，只提交原 `sessionId` 和 `turnId`。服务端重新鉴权，按固定结果恢复原件且核对内容，不重新提问或调用模型。

### 经营统计口径

经营统计以会话截止时间为准，快照另记生成时间。默认使用会话选择的北京时间窗口，自定义起止须成对提供带时区的 ISO 时间，包含起点、排除终点。各店独立返回覆盖情况，同名门店、机位和区域按各自标识区分，缺测不补零。

| 来源 | 统计口径 |
| --- | --- |
| 点位访问 | 只计完整落入窗口的北京时间小时，回执标明可统计区间 |
| 反馈、入会、评价任务 | 只计完整自然日。评价任务按开始日归属，提交数仅计其中在截止前已完成的任务 |
| 经营者填报 | 仅列完整落入窗口的记录，保留范围、来源、区间和单位，重叠填报不可累加 |
| 客流 | 快照覆盖生成时所在周和前两个自然周已结束的五分钟区间。全窗按有效秒数加权，同期仅使用同店、同机位、同修订、同画质和同区域在相同星期与时刻均完整有效的区间。没有配对时不计算变化 |

## 既有 Host 与 DataBridge 的独立维护

以下命令仅适用于还在维护的原生数据源。工作台的新会话直接按轮导出快照，无需注册 DataBridge。旧资料服务继续使用 `B1_HOST_URL` 与 `QWENPAW_DATA_API_TOKEN`。

### 选择跨店绑定方式

| 使用场景 | 导出与接收命令 | 绑定键 | 门店增减后的行为 |
| --- | --- | --- | --- |
| 同一经营者持续增开或调整门店 | `--owner-group` | `owner-` 开头 | 按经营者范围导出全部门店，沿用现有跨店数据源 |
| 数据源只允许使用登记时的门店集合 | `--group` | `all-` 开头 | 新集合需要注册新的固定范围或启用经营者绑定 |

两种绑定都由服务端按当前经营者完整枚举门店，不能指定任意子集。若同一经营者同时配置两种方式，当前集合的固定绑定优先。**会话按门店集合隔离**。增减门店后请刷新工作台，使用新范围提问。原记录保留，旧集合的会话不会带入新范围。

### 生成初始分析库

在工作台主机的仓库根目录用 Node.js 24 运行，确保 `SHOP_DATA_DIR` 与工作台服务一致。可在每条导出命令末尾添加 `--username 正式账号名` 选择该账号的门店。指定的账号不存在时会停止导出。省略该参数时沿用原部署的 `DEMO_MERCHANT_OWNER` 或其默认值，以兼容升级前的导出任务。以下命令从 `.env.local` 补充配置，服务环境已注入时可省略该参数。

```sh
node --experimental-transform-types --env-file-if-exists=.env.local scripts/b1-host-policy/export_snapshot.mjs --list
node --experimental-transform-types --env-file-if-exists=.env.local scripts/b1-host-policy/export_snapshot.mjs --owner-group --out /private/b1/owner.sqlite
```

1. `--list` 输出门店清单 `shopIds`、当前会话的门店范围键 `scopeKey` 和经营者绑定键 `bindingKey`。先核对门店清单。
2. `--owner-group` 校验完整门店集合，在同一业务库读事务中使用统一截止时刻生成聚合数据。若选择固定成员模式，将第二条命令中的 `--owner-group` 换成 `--group`，文件改用独立路径。两个参数互斥。
3. 保存实际导出命令返回的 `bindingKey` 和 `dataFile` 用于注册。固定模式的 `bindingKey` 等于 `scopeKey`。经营者模式的 `bindingKey` 不随门店增减而变化。输出还包含 `shopIds` 和 `bytes`。

如果要为某家门店单独开通对话，把 `SHOP_ID` 设为上面列出的门店 ID，再执行以下命令。输出路径必须为绝对路径。不同绑定使用不同文件，再次导出同一绑定会原地刷新。

```sh
node --experimental-transform-types --env-file-if-exists=.env.local scripts/b1-host-policy/export_snapshot.mjs --shop "$SHOP_ID" --out /private/b1/shop.sqlite
```

### 注册和绑定

1. 在现有 DataBridge 中新增只读 SQLite 数据源，指向刚生成的专用分析库。分机部署时先将初始库复制到 DataBridge 主机的私有目录，注册远端文件。不要注册 `shops.sqlite` 或 `monitor/traffic.sqlite`，不要改动已有默认数据源。
2. 导入新库的表结构和 `metric_definitions` 逐表说明，更新语义目录并编织知识图谱。记录新数据源 ID。跨店库通过 `shop_id` 关联 `store_profile`，该表的 `scope_key` 保存实际绑定键，所有门店的 `refreshed_at_utc` 一致。按门店核对 `coverage`、有效时长和可比时段。同名机位、区域和点位不能跨店合并。缺测时段保留未知。
3. 仅分机部署需要专用套接字。依照[异机快照同步](../scripts/b1-host-policy/README.md#异机快照同步)为每个绑定设置独立的 systemd 套接字和受限 SSH 命令。更新远端 `receive_snapshot.py`。在接收端固定文件路径、绑定键与数据源 ID，按实际导出方式选用对应命令。

```sh
python3 /path/to/receive_snapshot.py /private/b1/owner.sqlite "$OWNER_BINDING_KEY" "$OWNER_DATASOURCE_ID" --owner-group
python3 /path/to/receive_snapshot.py /private/b1/group.sqlite "$SCOPE_KEY" "$GROUP_DATASOURCE_ID" --group
python3 /path/to/receive_snapshot.py /private/b1/shop.sqlite "$SHOP_ID" "$SHOP_DATASOURCE_ID"
```

接收器要求目标文件已存在。它核对文件类型、绑定键、业务记录归属、表结构、刷新时间和数据源，拒收迟到的快照及超过 64 MiB 的上传。仅显式启用 `--owner-group` 且绑定键和两份库中的经营者标识一致时，才允许在更新的快照中增减成员。完整门店集合由工作台在读取业务库时核对。工作台收到提交确认后才发起分析。

4. 在工作台私有环境中设置 `B1_HOST_BINDINGS` 为单行 JSON。将下面的占位符换成实际返回值。`dataFile` 是工作台本机文件。共用同一文件系统时省略 `socket`。可只填写 `shops` 或 `groups`。显式配置的同店绑定优先，原有单店可继续只用 `B1_HOST_SHOP_ID` 等旧变量。

```dotenv
B1_HOST_BINDINGS='{"shops":{"<shopId>":{"datasourceId":"<shopSourceId>","dataFile":"/private/b1/shop.sqlite"}},"groups":{"<bindingKey>":{"datasourceId":"<ownerSourceId>","dataFile":"/private/b1/owner.sqlite","socket":"/run/b1/owner.sock"}}}'
```

5. 重新加载旧服务环境，核对相应数据源的归属和记录。可运行 `python3 -B scripts/b1-host-policy/test_receive_snapshot.py` 验证接收协议。

### 变更与迁移

异机部署升级时先更新接收端 `receive_snapshot.py`，再更新工作台。首次刷新时，导出端和接收端会在写事务内为旧版 `task_activity` 追加可空的北京时间提交日期 `local_submit_date`，保留原有文件和绑定。接收端拒绝结构降级及其他列变更。刷新前旧快照缺少提交日期，经营工具只报告任务启动数。刷新后同步更新 DataBridge 的表结构和指标说明。

从固定成员迁移到经营者绑定，或更换经营者时，使用新的分析文件、数据源 ID 和接收命令。保留旧库及历史记录，切勿把旧文件直接改绑。若保留现有固定绑定，成员集合匹配时仍会优先使用该数据源，新增店后自动选用已配置的经营者绑定。没有匹配绑定时跨店问答不可用，系统不会改用某家单店处理跨店问题。

只改门店名称、机位别名、标定或经营数据时，成员集合不变，下次问答前自动刷新分析文件。无需重新建立门店绑定。
