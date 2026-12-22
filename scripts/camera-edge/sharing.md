# 门店互联的本机客流查询

来源门店在 [P1 客流服务](traffic.md) 之外单独启动 `traffic.sharing`。接收端无需安装摄像头或分析服务。此进程仅提供当前可共享的入口和最近结束的一个五分钟窗口的单门线进入人次估算。它不拉流、不启动模型、不连接 MQTT 或外部网络。默认安装不会启动此入口。

## 部署边界

- 使用已安装的客流 Python 环境及同版 `traffic/`、`camera_edge/`。沿用[门店监控](monitor.md)的同账号试点布局，客流读取进程、A2 和经营库使用同一非特权系统账号。互联节点使用独立非特权账号。
- 将 `traffic.json`、`edge.json`、已核准的机位来源文件和分析操作状态留在 P0/P1 的私有配置目录。读取进程通过 P0 的本地验证流程核对设备身份。本机节点取得绑定摘要、入口显示名和对应的 A2 经营门店 ID。
- 为各 SQLite 文件保留原本的同账号私有目录。授权库文件要求 0600。只读方式打开数据库，读取活动 WAL 要求本机 SQLite 能访问共享内存及 WAL 文件。禁止把数据库、机位文件或它们的目录授权给节点账号。
- 单独创建套接字目录。跨账号时由客流账号持有，权限 0710，目录组只包含本机节点和客流账号，路径各级允许两者穿行。同账号隔离测试使用 0700。独立端点与预览、热力图和管理操作分开。
- 已创建正式 A2 组织，经营门店归该主体所有，安装人员已完成监控绑定。要对外共享，至少要有一个获准机位完成主门线标定，并在对应客流库登记生效版本。门线标定需包含门内外确认区域。临时预览、旧安装任务或演示凭据不能用于共享。

在客流账号下运行以下示例。先按安装实际位置设置 `MERCHANT_ACCESS_DIR`、`MERCHANT_ORIGIN`、`SHOP_DATA_DIR`，并将 `node_uid` 设为互联服务的数字 UID。所有路径均使用绝对路径。

```bash
cd "$HOME/.local/share/nfc-camera-traffic"
umask 077
venv/bin/python -B -m traffic.sharing \
  --config "$HOME/.config/nfc-camera-edge/traffic.json" \
  --db "$HOME/.local/state/nfc-camera-traffic/traffic.sqlite" \
  --access-db "$MERCHANT_ACCESS_DIR/monitor.sqlite" \
  --shops-db "$SHOP_DATA_DIR/shops.sqlite" \
  --origin "$MERCHANT_ORIGIN" \
  --socket /run/plaza-traffic/summary.sock --client-uid "$node_uid"
```

入口可由客流账号的 systemd 用户管理器按需激活。匹配的 `.socket` 使用单个 `ListenStream`、`Accept=no`，监听路径与 `--socket` 相同。跨账号时指定 `SocketMode=0660` 和上述专用组，提前建好可穿行的专用目录。`.service` 使用同一启动命令和客流运行目录，建议设置 `UMask=0077`、`NoNewPrivileges=true`、`LimitCORE=0` 和 `RestrictAddressFamilies=AF_UNIX`。监听者必须使用互联节点实际核验的客流 UID。入口检查激活进程、描述符数量、端点类型及路径，逐连接通过 `SO_PEERCRED` 校验调用方。停止按需服务时先停对应套接字，避免后续请求重新激活。

## 受限接口

每个 Unix 流连接只允许一行 UTF-8 JSON，含换行最多 2048 字节。调用者是本机互联服务，由其核验双端身份、授权方向、代次、期限及持续授权起点。浏览器和远端不能指定本机主体、绑定摘要、时间或路径。

| 本机请求 | 成功响应 |
| --- | --- |
| `{"op":"sources","owner":"demo-merchant"}` | `sources` 数组，基础字段为 `id`、`label`、`shopId`。分别表示来源端绑定摘要、显示名和 A2 经营库门店主键 |
| `{"op":"summary","owner":"demo-merchant","source":"<本机来源摘要>","since":1797588000000}` | `summary` 包含 `state`、`start`、`end`、`asOf`、`revision`、`plannedMs`、`validMs`、`entries` |

共享入口只交付主门线进入估算及其时间、覆盖和修订信息。离开人次、区域人数、停留、热图、图像、检测框及轨迹均留在本机。

来源端按 `shopId` 将入口归到本机门店。它必须同时匹配当前组织的 `shops.id`、门店配置内的 `merchant.id` 和监控绑定内的门店 ID。同名门店分别核对，经营门店改名不改变来源标识，同一机位同时绑定多家门店时拒绝提供来源。`id` 和 `shopId` 仅限本机使用，禁止加入邀请、对端目录或跨端摘要。接收端使用授权时分配的资源引用。

门店移交后如仍存在冲突的监控绑定，应先由安装人员清理旧映射，再重新授权。RTSP 和 ONVIF 机位使用本机来源文件的登记版本核验，重新登记相同地址也需要新授权。米家机位使用账号、设备和镜头核验，同一设备自动换址可沿用授权，更换米家账号需重新授权。

计划内没有任何已标定门线时，查询返回 `{"sources":[]}`，已授权的旧来源也无法读取摘要。此时无需查询客流库。机位名称为 `door` 或已打开热力图均不能代替门线标定。

服务按 UTC 整五分钟确定左闭右开窗口，界面展示北京时间。所有时刻均为整数 Unix 毫秒。授权覆盖整个窗口后才允许返回数值。暂停后恢复或中断后续批时，由互联服务重设 `since`。读前及交付前分别核验实际归属、监控绑定版本、网关、设备、标定、分析启停与维护状态。换绑、校准变化或关停应停止当前共享，返回 `source_invalid` 的旧来源不可继续使用。仓储繁忙或不可读返回 `unavailable`。服务不会回退到更早窗口。

| 摘要状态 | 含义 |
| --- | --- |
| `waiting` | 最近结束的窗口尚未被当前授权完整覆盖 |
| `unplanned` | 该窗与分析计划无交集 |
| `pending` / `delayed` | 尚未提交计划末秒。自该窗计划交集结束起 15 秒后标为延迟 |
| `unavailable` | 计划片段、统计口径或桶身份无法核准，需本地复核 |
| `missing` | 落库进度已到但缺少记录或没有有效观测 |
| `partial` / `complete` |  `entries` 为已观测到的进入人次估算，重复通过可多次计入。观测不足整窗时标记部分覆盖，禁止按比例推算 |

只有最后两种观测状态允许数字，其他状态的 `entries` 均为空。整窗覆盖率用 `validMs / 300000`，先根据原始值判定完整性，再保留整数毫秒。计划只覆盖部分窗口时保留实际覆盖，例如计划 120 秒且有效 120 秒时整窗覆盖 40%。迟到的结算回执可提高已结束桶的修订号。同一授权、门线和窗口只接纳更高的修订并替换旧值。停止服务时不会修改 P1 采集、标定或补传状态。

## 离线验证

在源码的 `scripts/camera-edge` 下将 `py` 指向同一客流 Python 解释器。测试使用空的临时目录，无需现场摄像头、生产权限或信令账户。

```bash
"$py" -B -m unittest tests.test_traffic_sharing
```

本地双节点联调可由测试夹具生成独立的组织、监控、经营和客流库。默认 `demo-merchant`，可通过 `--owner`、`--origin`、`--shop` 设置隔离的测试身份。最近两个已结束窗口各有三次合成进店观测。联调读取时需要测试授权覆盖整窗，跨窗口后可在新目录重新生成夹具。该夹具不会自动跟随时钟采集。

```bash
lab=$(mktemp -d)
"$py" -B -m tests.sharing_fixture "$lab"
"$py" -B -m traffic.sharing --config "$lab/traffic.json" --db "$lab/traffic.sqlite" \
  --access-db "$lab/monitor.sqlite" --shops-db "$lab/shops.sqlite" \
  --origin https://a.test --socket "$lab/summary.sock" --client-uid "$(id -u)"
```
