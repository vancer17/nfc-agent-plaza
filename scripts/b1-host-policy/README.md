# B1 原生 Host 经营诊断规则

`v2.0.0.patch` 相对 [QwenPaw-Data v2.0.0](https://github.com/agentscope-ai/QwenPaw-Data/releases/tag/v2.0.0)（`3d0675c`）记录 B1 专用的经营诊断角色、工具选择原则、对话说明与提问工具描述差异。B1 采用经典 Agent 方式：由模型按问题自主选择工具，不强制经过固定路由、计划或报告工作流；经营数据优先使用会话级 `b1_store` 业务工具，地图与资料使用 `b1_maps`。

补丁针对上游 `qwenpaw-data-host-core` 的 `prompts/AGENT.md` 和 `agent/tools/ask_user_question.py`，调整 B1 的业务提问、补充资料和计划执行提示。保留上游同版本的 [Apache-2.0 许可](LICENSE)与[署名说明](NOTICE)。

## 安装与升级

激活承载 B1 的专用 Python 虚拟环境，在 AI 超市仓库根目录执行以下命令。需提供系统 `patch` 命令。异机部署时请将 `apply.py`、`v2.0.0.patch` 和 `v2.0.0-skip-upgrade.patch` 放在 Host 机器的同一目录，并相应调整命令路径。

```sh
python scripts/b1-host-policy/apply.py --check
python scripts/b1-host-policy/apply.py
python scripts/b1-host-policy/apply.py --check
```

`--check` 预览将使用的补丁，不改动已安装的 Host 文件。首次安装使用完整补丁。已安装旧版 B1 策略时，程序会在临时副本验证升级后的说明和工具描述均匹配当前版本，再仅更新 `prompts/AGENT.md` 中有关补充信息及回答交付的规则。再次检查应显示「无需改动」。如有冲突，请核对本地定制与补丁上下文，保留需要的定制。

有改动时重启对应的 Host 实例。若使用默认本机地址，可运行 `curl -fsS http://127.0.0.1:8766/health` 检查服务。重新安装同版本 Host 后可以再次应用补丁。恢复上游规则时，执行 `python scripts/b1-host-policy/apply.py --restore` 并重启 Host。升级上游版本前，需对照新版本的规则及工具重新验证补丁。

店主选择「本次跳过」后，Agent 应沿用原问题、可用资料和统计周期，完整给出已核实的结论、关键依据和判断边界。没有可靠记录时说明缺口。不要再次索取跳过的资料，不要把缺测当零，也不要在正文中列出内部执行文件。面向门店负责人的正文使用经营语言，不展示表名、字段名、SQL、技术口径和计算过程。可以用 `python3 -B scripts/b1-host-policy/test_apply.py` 在临时目录验证安装、升级、回滚与冲突处理。

## 异机快照同步

Host 与工作台共用同一份分析文件时，无需设置 `B1_HOST_SNAPSHOT_SOCKET`。分机部署时，可在工作台主机使用私有 Unix 套接字和 SSH 将刚生成的分析快照送到 DataBridge 所在主机。以下方式不会启动常驻的文件接收端口。

每个范围使用独立的专用库、注册 ID 和接收命令。新增单店和「所有门店」请先按[多门店部署步骤](../../docs/b1-multi-shop.md)生成初始库、注册并配置 `B1_HOST_BINDINGS`。以下步骤保留原单店接入方式。

1. 在工作台主机按[单店快照步骤](../../README.md#b1-经营诊断)生成分析文件。为该门店在 DataBridge 主机上创建私有目录，放置该快照。只注册该文件为只读数据源，并按当前表结构导入语义目录。保留其他门店的绑定和默认数据源设置。
2. 在 DataBridge 主机部署 `receive_snapshot.py`。指定专用账户，允许它读写本店的分析文件和所在目录。用服务端固定参数调用下面的命令，路径和两个标识均须对应新注册的门店。禁止传输业务库、监控配置或其他店铺的快照。
3. 在工作台主机使用 systemd 的 `Accept=yes` 套接字，设置 `SocketUser` 为工作台服务账户、`SocketMode=0600`。每个连接由模板服务使用 `StandardInput=socket` 和 `StandardOutput=socket`，通过校验主机密钥的非交互 SSH 运行接收命令。设置运行超时短于 30 秒，错误输出单独写入日志。Host API 可通过仅监听本机回环的 SSH 转发接入。
4. 工作台的 `B1_HOST_DATA_FILE` 指向本地单店分析文件，`B1_HOST_SNAPSHOT_SOCKET` 指向上述套接字。配置该门店的 `B1_HOST_SHOP_ID`、注册返回的 `B1_HOST_DATASOURCE_ID` 及 Host 访问地址和私有令牌。工作台仅在事务提交得到确认后发起分析。同步失败时用户可以保留问题稍后重试。

```sh
python3 /path/to/receive_snapshot.py /private/shop/analysis.sqlite "$SHOP_ID" "$DATASOURCE_ID"
python3 /path/to/receive_snapshot.py /private/group/analysis.sqlite "$SCOPE_KEY" "$GROUP_DATASOURCE_ID" --group
python3 /path/to/receive_snapshot.py /private/owner/analysis.sqlite "$OWNER_BINDING_KEY" "$OWNER_DATASOURCE_ID" --owner-group
```

单次输入包含一行 UTF-8 JSON（`shopId`、`datasourceId`、`bytes`）及对应长度的 SQLite 文件，写完后关闭发送端。跨店命令在协议字段 `scopeKey` 中发送绑定键，核对两份库的绑定键和各业务表的门店归属。`--group` 同时要求成员集合完全一致。仅 `--owner-group` 配合固定的 `owner-` 绑定键，才允许在更新的快照中增减门店，门店清单由导出端在业务库读事务内核对。接收器限制为 64 MiB，核验两端文件的应用标识、表结构、完整性、门店和刷新时间，保留目标文件路径和权限。只有事务完整提交才返回一行 `OK`。可在仓库根运行 `python3 -B scripts/b1-host-policy/test_receive_snapshot.py` 验证拒收和回滚行为。
