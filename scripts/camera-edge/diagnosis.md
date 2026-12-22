# B1 本机客流汇总

经营诊断从本店的 P1 仓储按需读取已提交的客流汇总。门店必须已开通 B1，操作人需有本店的经营诊断查看权限。启用本入口后，该权限可读取经营聚合指标。视频预览、原图、轨迹、设备地址、关联状态与热图均不进入诊断文件。[门店互联](sharing.md)使用独立端点，只交付获批的单窗摘要。

## 安装与撤下

本机试点与[标定控制器](calibration.md)采用同一个非特权 Linux 用户。使用与工作台同版本的 [P1 包和虚拟环境](traffic.md)，核实已复制 `traffic/diagnosis.py`、`traffic/diagnosis_store.py` 及配套代码。仅需按实际部署设置受信站点 `MERCHANT_ORIGIN`、授权目录 `MERCHANT_ACCESS_DIR` 和经营库目录 `SHOP_DATA_DIR`。各目录需使用绝对路径并由本用户独占。监控库文件权限应为 0600。

首次安装时从仓库根目录执行。此操作只发布新的只读单元和私有配置，服务由首个本机请求激活。

```bash
set -eu
umask 077
test -f "${MERCHANT_ACCESS_DIR:?}/monitor.sqlite"
test -f "${SHOP_DATA_DIR:?}/shops.sqlite"
test -n "${MERCHANT_ORIGIN:?}"
test -f "$HOME/.local/share/nfc-camera-traffic/traffic/diagnosis.py"
units="$HOME/.config/systemd/user"
file="$HOME/.config/nfc-camera-diagnosis.env"
test ! -e "$file"
test ! -e "$units/nfc-camera-diagnosis.service"
test ! -e "$units/nfc-camera-diagnosis.socket"
printf 'MONITOR_ACCOUNTS=%s/monitor.sqlite\nSHOP_DATABASE=%s/shops.sqlite\nMERCHANT_ORIGIN=%s\n' \
  "$MERCHANT_ACCESS_DIR" "$SHOP_DATA_DIR" "$MERCHANT_ORIGIN" >"$file"
install -m 0600 scripts/camera-edge/nfc-camera-diagnosis.{socket,service} "$units/"
systemctl --user daemon-reload
systemctl --user enable --now nfc-camera-diagnosis.socket
printf 'B1_TRAFFIC_SOCKET=%s/nfc-camera-diagnosis/history.sock\n' "$XDG_RUNTIME_DIR"
```

把输出的 `B1_TRAFFIC_SOCKET` 绝对路径写入 Next 私有环境。可选 `B1_TRAFFIC_DOORS=main,side`，内容是本店已标定的主门线 key，以半角逗号分隔。同一物理入口只选一个主视角，重复视角由现场核准时排除。未指定时仅导入视野与区域。未知、重复或失效的门线会使本轮客流不可用。浏览器无法指定路径、门线、账号或组织。

按[经营诊断部署说明](../../README.md)重新生成本店专用分析文件，确保 DataBridge 只读源刷新表结构和 `metric_definitions` 语义目录。更新 Next 后发起一次本店经营诊断。可用 `systemctl --user status nfc-camera-diagnosis.service` 检查读取端。停用时先撤掉 Next 的两个客流环境变量，再运行以下命令并重新生成本店专用分析文件以清空旧的客流快照。不要覆盖 P1 历史库。

```bash
systemctl --user disable --now nfc-camera-diagnosis.socket
systemctl --user stop nfc-camera-diagnosis.service
```

## 数据和授权边界

- 诊断请求锁定会话时刻后，Next 根据现有 `diagnosisWindows` 取北京时间的两个同期，使用本机套接字请求一次。P1 写入器在同一事务内更新各项五分钟桶与处理游标。读取端查询一致的已提交快照，同一机位、规则、统计项、桶起点只保留最高修订。迟到确认会在下一轮诊断中替换旧值。没有定时查库、后台同步或新写入者。
- 读取端逐连接核实内核提供的 UID。读取前与交付前分别核对受信站点、组织与门店归属、监控绑定、设备来源、分析授权、标定指纹和生效时间。只含当前计划、当前版本已授权的整桶。变更标定后不把旧口径拼进新统计。已有分析报告保留原来取数时的历史口径。
- `comparison_activity` 保存本期和上期的 UTC 左闭右开边界及触点访问次数。`traffic_activity` 每期每个统计项一行，保留实际完整计划区间、逐桶修订和有效秒。通过 `comparison_window` 与 `period` 对照同一批次的 `merchant_measures` 订单，并核实业务范围。不同镜头不相加，禁止将触点、订单与客流解释为个人转化。
- 当前未结束的桶、计划首尾不满五分钟的片段及未完成结算的桶不提供观测。完整结算但观测不足时只报告观测到的值。平均在场人数为总人秒除以总有效秒。无有效秒时保留空值，缺测与实测零分开。
- `metric_definition` 使用 `B14` 脚点口径，保留确认过门、区域进入、有效停留、片段分布与截断信息。详细定义见分析文件的 `metric_definitions`。空间统计仅在位置核准且有有效观测时提供；缺测不补零，不积分缺测时长。
- `comparable=1` 要求两期同项、同口径、同标定，完整覆盖请求内全部五分钟整桶。仅当两期目标字段都有值时才比较该字段。切换或覆盖不全时分列实际观测，缺少同期说明不可比。新列随本店专用快照在同一事务中补齐。
- 一个连接只接受一条固定查询，最多 2048 字节。两期各不超过七天，一次最多 100000 个五分钟统计项、256 行聚合结果、2000000 字节响应。工作台等待预算为四秒。授权失效、超限、服务不可用或响应异常时，本轮新快照清空旧客流记录，其他经营证据仍可使用。单店文件只保存本轮比较窗口，并发使用时须匹配本轮 `comparison_window`，不匹配即为暂无该窗口的数据。

## 验证

从仓库根目录使用安装了 P1 依赖的 Python 解释器与项目 Node 环境运行。测试仅使用临时数据库和私有本机套接字。

```bash
(cd scripts/camera-edge && "$py" -B -m unittest \
  tests.test_traffic_diagnosis tests.test_traffic_sharing)
npm test -- src/server/b1/host-traffic.test.ts src/server/b1/host-snapshot.test.ts src/server/b1/host-chat.test.ts src/server/b1/chat-runs.test.ts
```
