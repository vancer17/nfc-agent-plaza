# 单镜客流标定与发布

选中「门店监控」里的一路画面，打开「更多操作 → 打开标定任务」。发布者可从同一位置进入「复核标定任务」。常规任务在原工作台内展开，进入时释放预览订阅，返回时重新核实授权、恢复分屏和焦点。未保存时可选择保存后离开、放弃或继续编辑。独占移机和已有任务书签仍可走独立入口。任务号只能定位，不能代替工作台登录。未获任务的商家、取景配对和共享接收方没有编辑入口。

## 首次安装

工作台、标定控制器、P0 采集、P1 分析和监控桥在同一 Linux 用户下运行。首版每个控制器只管理一个本机计划。复用 [CPU 环境](traffic.md) 及[普通监控桥](monitor.md)。独立服务不启动摄像头，不提供 TCP 端口，不获取设备口令。只有明确核准的发布可停启普通桥和 P1。先核实两个常驻单元名为 `nfc-camera-monitor.service` 与 `nfc-camera-traffic.service`，工作台与控制器均可访问同一套私有数据库。服务不会按请求切换路径、网关或命令。

从工作台版本目录运行下列命令。先设置 `MERCHANT_ORIGIN` 为工作台完整受信站点，`MERCHANT_ACCESS_DIR` 和 `SHOP_DATA_DIR` 为工作台实际使用的绝对路径。新安装前核实不存在同名配置。升级时保留已有配置、标定日志和授权库，仅在没有未完成发布时切换版本目录。

```bash
set -eu
umask 077
test -f "${MERCHANT_ACCESS_DIR:?}/monitor.sqlite"
test -f "${SHOP_DATA_DIR:?}/shops.sqlite"
test -n "${MERCHANT_ORIGIN:?}"
file="$HOME/.config/nfc-camera-calibration.env"
test ! -e "$file"
printf 'MONITOR_ACCOUNTS=%s/monitor.sqlite\nSHOP_DATABASE=%s/shops.sqlite\nMERCHANT_ORIGIN=%s\n' \
  "$MERCHANT_ACCESS_DIR" "$SHOP_DATA_DIR" "$MERCHANT_ORIGIN" >"$file"
unit="$HOME/.config/systemd/user/nfc-camera-calibration.service"
test ! -e "$unit"
sed "s|^WorkingDirectory=.*|WorkingDirectory=$PWD/scripts/camera-edge|" \
  scripts/camera-edge/nfc-camera-calibration.service >"$unit"
systemctl --user daemon-reload
systemctl --user enable --now nfc-camera-calibration.service
for try in $(seq 1 30); do
  if test -S "$XDG_RUNTIME_DIR/nfc-camera-calibration/control.sock"; then break; fi
  sleep .3
done
test -S "$XDG_RUNTIME_DIR/nfc-camera-calibration/control.sock"
```

给 Web 服务设置 `MONITOR_CALIBRATION_SOCKET` 为上面套接字的实际绝对路径，更新 Web。控制器使用独立的运行目录，长任务和恢复记录在 `~/.local/state/nfc-camera-calibration/publications`。日常查看状态可用 `systemctl --user status nfc-camera-calibration`。回退 Web 版本时先确认没有在途任务，再撤下 Web 的标定环境变量和控制器。不得删除发布日志、覆盖数据库或直接降级分析修订。

## 签发与撤销

在工作台版本目录及同一账号环境中使用本机工具。先从设备绑定和门店库核实真实标识。以下例子使用环境变量，避免依赖显示名。

```bash
node scripts/calibration-access.mjs issue --shop "$shop" --channel "$channel" --user "$editor" --minutes 60
node scripts/calibration-access.mjs revoke "$task"
```

- 默认有效期为 30 分钟，可选 1 至 480 分钟。可用 `--founder` 代替 `--user` 明确指定本站初始管理员。任务还受正式会话、门店归属、查看权限、机位和绑定版本约束。到期后用 `--resume "$task"` 将同一作者、机位、绑定及维护用途的已保存草稿复制到新任务。复制不继承复核和发布授权。
- 默认仅可编辑、保存、预检和提交。需发布时另签含 `--publisher "$admin"` 的任务，或管理员本人在明确获准后使用 `--publish`。核准需要门店绑定覆盖整份计划、重新输入管理员本人密码、确认切换影响。签发新任务不会撤销旧任务。应按需撤销不再使用的授权。
- 移机按[现场取景](monitor.md)先完成隐私范围及录像复核，停普通监控桥与 P1，使用同一监控套接字启动 A2 单路独占取景，再以 `--maintenance` 签发对应任务。移机后重新绘制，原有隐私遮挡继续锁定。签发和关闭页面均不解除维护。核准预约后，在切换前结束独占取景、释放锁。控制器只恢复切换时实际运行的服务，维护结束原本停用的服务仍由现场按原运行意图启动、核实新画面和首个有效秒。禁止清除待复核文件绕过核准。

## 标定画面

只需要人数、到访或停留时直接进入「分区」，无需画门线。若已在草稿添加门线，选「删除整条门线」会同时移除它的两个确认区，保留统计区、遮挡和热力排除。移除正式门线会改变计数范围，需核对差异后再提交。

### 门口进出

1. 展开右栏「门线」。选择「进出门线」后拖出一段线或点两个端点，黄实线表示计数范围，延长的虚线用于判断两侧。分别选「门外确认区」「门内确认区」，用多边形点选或切换到矩形拖出。也可先画区域。三者独立，移动线段只改变门线，旧稿保持原坐标。
2. 「绘制辅助」默认开启。门线本身无法判断真实店内方向。能判定当前工具的禁画侧后，画面才会显示浅灰斜纹和提示。首次点在门线上不能选定方向。错误侧拒绝落笔，可关闭辅助进行自由修改。灰色提示只用于编辑，原有隐私遮挡继续生效。
3. 按现场通行方向核对蓝色门外区、绿色门内区和白箭头。两区画反可「交换门内外」，错误操作可撤销。给两侧留出能连续看到脚点的地面。需要调整旧稿时，打开「复核」进行预检，选择「定位问题」再改动高亮点。
4. 「保存草稿」后可点「预览草稿」回到当前机位，用虚线对照实际画面，待复核版本仍标为未生效。普通「返回监控」只展示正式标线。草稿不会修改分析规则或隐私遮挡。切换门店、授权失效、机位基线变化后须重新核对。

### 多边形编辑

统计区、追加的隐私遮挡、热力排除和两侧确认区都可沿边编辑。依次点选轮廓，点击首点或「完成绘制」收笔。选中已完成的图形后，点任意边或加号插点，包括尾点到首点的边。按住插点后可以直接拖动，一次撤销即可还原。点空白取消选中。选中顶点后可按方向键微调，点「删除顶点」或按 Delete、Backspace 删点。已闭合的多边形至少保留 3 点，最多 64 点。原有遮挡锁定，门线本身固定为两个端点。

## 核对与发布

1. 确认店名、机位和视角。只读取已遮挡定格，短期引用最长 15 分钟。后台、撤权、断线、换源或过期时停止显示。重新定格后核实来源。账号库只保存必要的几何、显示名、依据和审计字段。已有遮挡仅可追加。热度排除只影响热度，不等于录像打码。
2. 统计区、遮挡、热度排除各最多 16 个多边形。半成品可保存草稿，保存成功会清空本次撤销记录。展开「复核」点击「预检」，按提示处理错误后再提交。黄色提示用于核对视角和遮挡。正式判定由边缘服务对整份计划预检。预检通过只表示规则可用，现场计数效果需另行验证。
3. 核对差异、候选修订、受影响路数和生效时间。提交复核后，若已跨过预检窗口，由编辑者重新预检并提交。已有跨镜关联的目标机位需要专项复核。普通编辑不改变采集、分析、热度开关或共享授权。
4. 核准后由独立服务预约五分钟整点前约 5 秒停稳整份计划的监控桥和 P1，P0 继续运行。账号或视角失效、锁冲突和结算进度不符均会阻断切换。未改通道保留修订。缺测段不能当作零客流。页面关掉后可重开查询，注销或撤权可能取消尚未执行的发布。
5. 「已生效」要求新版本回读与有效观测。原先停用的分析保持停用。核对其它机位恢复及热度重新积累。在「门店管理 → 客流共享」核对新来源。已共享机位升版可能令旧授权失效，按[共享流程](sharing.md)重新配对，接收端只读取完整授权窗口。
6. 失败先核实任务回执、服务状态、配置版本和维护记录。替换后状态不明时保持暂停，由现场核对。仅在来源、设备、画幅和遮挡仍兼容时提供「载入上一版几何」，回退同样要保存、预检、审批，生成更高修订，不降低进度。

## 阶段推送与首秒回执

工作台通过同源 `POST /api/monitor/calibration` 的 `watch` 命令订阅本次任务的一个发布编号或一个定格引用。控制器先注册监听，再发送当前快照。发布阶段来自私有日志的原子替换事件，重连和重新进入页面都从已提交状态恢复。定格随授权库、门店归属、机位来源、P0 在线状态或代次变化重新核验。切换账号、离开前台和断线均会收回定格。重开时点「重新核实」即可查看已受理任务。

响应为逐行 JSON。反向代理应关闭缓冲并让读超时大于 40 秒。正常空闲时每 15 秒仅发送一个空行，保活不访问仓储。普通命令和订阅各允许 8 个并发连接。活动订阅受账号会话、任务期限和定格有效期限制，终态会结束发布订阅。

发布调度由新任务、停稳窗口、生效边界和观测回执驱动。分析器在每个进程内对每路新版本的首笔有效秒事务提交后，在库同目录原子替换一个以 `.observed` 结尾的空文件。该文件只用于唤醒，无法证明有效性。控制器在恢复、收到通知及 90 秒截止时，从已提交的同一库快照核对修订、指纹、生效时间和有效观测。原监控桥启用时还须核对同一采集代次的新版本遮挡画面。零人但有效的观测可以确认，整秒缺测不能确认。原本停用的分析仍保持停用。

## 隔离验证

在没有站点环境文件的独立源码副本中使用已安装的工作台依赖、Chromium、[客流离线环境](traffic.md#在不接摄像头的环境复跑)和已核验的统一检测模型。测试根目录必须尚不存在。浏览器验收仅管理自己创建的两个合成输入和临时子进程。默认到核准对话框为止，设置 `CALIBRATION_SWITCH=1` 可走完真实时钟边界、恢复、来源查询和撤权。可设置 `CALIBRATION_SHOTS` 将无凭据的合成画面保存到私有目录。

```bash
export CALIBRATION_LAB="$(mktemp -d)/station"
export TRAFFIC_APP="$app"
export OPENBLAS_NUM_THREADS=1 OMP_NUM_THREADS=1 NEXT_TELEMETRY_DISABLED=1
npm run build
CALIBRATION_SWITCH=1 node node_modules/@playwright/test/cli.js test --config=e2e/monitor-calibration.config.ts
(cd scripts/camera-edge && "$TRAFFIC_APP/venv/bin/python" -B -m unittest tests.test_traffic_calibration_publish tests.test_traffic_calibration_events)
```


若要增加原画幅验证，在同一隔离目录另开一轮，使用新的 CALIBRATION_LAB，设置 CALIBRATION_VIDEO=1，并用下面的 Caddy 配置在回环转发。可通过 CALIBRATION_BROWSER 指定支持 H.264 的 Chromium 可执行文件。浏览器先验证 WebRTC 再模拟兼容流，两次均检查双路播放时钟、空场同步、无多余按钮和切换焦点时订阅稳定性。测试结束停止临时代理。

```caddyfile
{
  admin off
  auto_https off
}
http://127.0.0.1:3250 {
  bind 127.0.0.1
  @monitor path /api/monitor/live /api/monitor/media
  reverse_proxy @monitor unix/{$CALIBRATION_LAB}/live.sock
  reverse_proxy 127.0.0.1:3249
}
```

合成验收不评价真实客流精度。实机移位、真实规则发布、共享授权和独立计数盲测另行安排。
