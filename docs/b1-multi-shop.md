# 经营诊断的多门店数据源

工作台沿用现有 QwenPaw-Data Host、DataBridge、`B1_HOST_URL` 和 `QWENPAW_DATA_API_TOKEN`。每家开通对话的门店和“所有门店”各用一份专用分析库、一个只读数据源 ID。原有单店配置可以保留。跨店库从经营者名下所有门店直接汇总，单店是否另外注册不影响汇总范围。

## 选择跨店绑定方式

| 使用场景 | 导出与接收命令 | 绑定键 | 门店增减后的行为 |
| --- | --- | --- | --- |
| 同一经营者持续增开或调整门店 | `--owner-group` | `owner-` 开头 | 下次问答前自动更新全部门店，沿用现有跨店数据源 |
| 数据源只允许使用登记时的门店集合 | `--group` | `all-` 开头 | 新集合需要注册新的固定范围或启用经营者绑定 |

两种绑定都由服务端按当前经营者完整枚举门店，不能指定任意子集。若同一经营者同时配置两种方式，当前集合的固定绑定优先。**会话按门店集合隔离**。增减门店后请刷新工作台，使用新范围提问。原记录保留，旧集合的会话不会带入新范围。

## 经营工具的读取范围

跨店问答只向 Host 派发 `b1_store` 的只读凭证。每次调用均核验会话、执行租约、数据源和完整门店集合。等待追问时暂停读取，只有对应原生任务收到同一问题的续答时才可恢复。停止、结束、租约过期或门店范围变更后，旧凭证不能继续查询。它不能调用地图、资料空间或写入工具。跨店快照的门店概况只提供名称、业态、营业时间和生成时间，排除地址、定位及相册清单。

经营统计以会话截止时间为准，快照另记生成时间。默认使用会话选择的北京时间窗口，自定义起止须成对提供带时区的 ISO 时间，包含起点、排除终点。各店独立返回覆盖情况，同名门店、机位和区域按各自标识区分，缺测不补零。

| 来源 | 统计口径 |
| --- | --- |
| 点位访问 | 只计完整落入窗口的北京时间小时，回执标明可统计区间 |
| 反馈、入会、评价任务 | 只计完整自然日。评价任务按开始日归属，提交数仅计其中在截止前已完成的任务 |
| 经营者填报 | 仅列完整落入窗口的记录，保留范围、来源、区间和单位，重叠填报不可累加 |
| 客流 | 快照覆盖生成时所在周和前两个自然周已结束的五分钟区间。全窗按有效秒数加权，同期仅使用同店、同机位、同修订、同画质和同区域在相同星期与时刻均完整有效的区间。没有配对时不计算变化 |

## 生成初始分析库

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

## 注册和绑定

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

5. 重新加载工作台服务环境。在经营诊断内切换单店和所有门店，分别询问本周各店有记录的客流时段，核对回答、门店名称和缺测提示。在原有单店查看历史会话。可运行 `python3 -B scripts/b1-host-policy/test_receive_snapshot.py` 验证接收协议。

## 变更与迁移

异机部署升级时先更新接收端 `receive_snapshot.py`，再更新工作台。首次刷新时，导出端和接收端会在写事务内为旧版 `task_activity` 追加可空的北京时间提交日期 `local_submit_date`，保留原有文件和绑定。接收端拒绝结构降级及其他列变更。刷新前旧快照缺少提交日期，经营工具只报告任务启动数。刷新后同步更新 DataBridge 的表结构和指标说明。

从固定成员迁移到经营者绑定，或更换经营者时，使用新的分析文件、数据源 ID 和接收命令。保留旧库及历史记录，切勿把旧文件直接改绑。若保留现有固定绑定，成员集合匹配时仍会优先使用该数据源，新增店后自动选用已配置的经营者绑定。没有匹配绑定时跨店问答不可用，系统不会改用某家单店处理跨店问题。

只改门店名称、机位别名、标定或经营数据时，成员集合不变，下次问答前自动刷新分析文件。无需重新建立门店绑定。
