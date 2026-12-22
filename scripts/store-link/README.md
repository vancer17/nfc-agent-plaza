# 门店互联 · P2-R1.1 受控试点

正式管理员在「经营管理 → 门店管理 → 客流共享」管理本机互联。默认关闭，停用期间可查看风险告知、启用服务，业务接口拒绝访问。「门店清单 → 添加门店」始终直接登记本地门店。门店编辑、监控、分析和补传不依赖互联。

1. A、B 的管理员分别选择「启用本机互联」，查看[门店互联服务使用说明及风险告知](../../src/domain/federation-notice.json)，主动勾选、验证本人密码，等待启用回执。具体数据仍需单独授权。
2. A 从门店行「共享客流」或「客流共享 → 共享本店客流」选择门线。门店行按门店 ID 检查可用入口，签发时再次核实绑定。预检没有可用入口时，只有当前账号能查看该店已绑定的通道才显示「检查监控设备」。
3. B 从「客流共享 → 接收邀请」导入。双方核对指纹、方向、范围及有效期并分别批准。待审批申请和现有配对直接显示在「客流共享」中。断线后先检查连接，缺测时不显示上次读数。
4. 在「客流共享 → 本机互联设置」关闭本机互联会取消未完成的邀请，暂停本机全部共享及接收，保留配对。再次启用时重新确认告知，原有授权须逐项恢复。对来源绑定校验更新后无法核实的旧授权，核准来源后重新配对。

第五版告知明确已核准脚点门线进入人次估算的范围、可能重复计入及有效观测限制。更新时两端旧版确认均会失效，管理员必须重新确认并启用。管理员的旧书签 `/merchant/federation` 和 `/merchant/system?tab=services` 经权限检查后转至 `/merchant/stores?tab=federation`，不转发邀请内容。后续升级告知版本或正文会触发主动停用，需要协调两端同步更新工作台、节点和客流只读接口。旧版确认仅保留用于审计。

签发时按[本机授权来源](../camera-edge/sharing.md)核对门线、方向和来源指纹。当前只共享已核准脚点门线的进入人次估算；授权引用中没有真实店号、机位号或本机来源指纹。

一个安装主体同时保持一份方向固定的配对。A 共享一家店一条门线，B 可以没有门店和摄像头。B 在自己的工作台扫码、粘贴邀请或导入单码 PNG。双方通过独立通话核对分组指纹后确认。交接邀请时避免公开或写入 URL 查询参数。浏览器实时扫码要求安全上下文及摄像头权限。邀请五分钟有效。取消、过期或未提交时重启均需新邀请。收到最终回执前无法读取数据。

## 部署

从仓库根执行，使用 Linux x86_64 和 CPython 3.13。需要保留两份 Python 源码、固定的 Broker 主机名文件和共用的告知 JSON。账户库、签发端、工作台与节点私有状态均保留在仓库外。Web 与节点使用不同的非特权系统用户。

```bash
python3.13 -m venv "$VENV"
"$VENV/bin/python" -m pip install --require-hashes -r scripts/store-link/requirements.txt
export PYTHONPATH="$PWD/scripts/store-link/src:$PWD/scripts/store-interconnect/src"
export PYTHON="$VENV/bin/python"
```

1. 按[既有 M1 离线签发流程](../store-interconnect/mqtt.md)分别激活 A/B，核对签发公钥和 MQTT CA，使用独立账号及受限 ACL。节点服务不得访问发证密钥、账号池或另一端设备目录。两端各自准备当前签名状态清单。
2. A 端按[只读客流接口](../camera-edge/sharing.md)准备已绑定且启用分析的真实门线。明确本机 A2 主体标识，不能用店名或管理员显示名代替。B 不需要客流进程。
3. 两端在各自节点运行下方 export，交给发放端两个公开摘要。运营人员独立核实这两个安装实例属于同一经营主体，再在受控发放端执行 issue。通过受信运维渠道把相同的签名成员文件分别送到 A/B。签发只批准节点身份，双方仍须交互配对。
4. 两端为节点服务建立专用私有状态目录（0700），以及专用 Unix 套接字父目录。跨用户时父目录属主为节点，模式 0710，受限组包含节点与 Web 用户。将工作台服务端的 `MERCHANT_FEDERATION_SOCKET` 指向本机 `WEB_SOCKET`。确认服务端配置了正式 A2 会话与受信来源。

```bash
# 安装节点，仅交付命令输出的摘要
"$PYTHON" -BP -m store_link.authorize export "$DEVICE" "$PIN" "$OWNER"

# 发放端，仅此处可使用发行密钥
"$PYTHON" -BP -m store_link.authorize issue "$ISSUER/issuer.key" "$EXPORT_A" "$EXPORT_B" "$MEMBERSHIP"
```

两端使用进程管理器运行下列命令。Web 仅与本机受限管理套接字通信，工作台和节点之间的管理员信任边界是已鉴权的 Web 服务及其专用 UID。开关关闭时只保留本地控制入口，不启动外部连接。Web 服务用户不能读取节点密码、私钥或直接访问未受限制的控制接口。

```bash
# A 配置 source_args。B 使用 source_args=()
source_args=(--traffic "$TRAFFIC_SOCKET" --traffic-uid "$TRAFFIC_UID")
"$PYTHON" -BP -m store_link \
  --device "$DEVICE" --root "$PRIVATE_STATE" --owner "$OWNER" \
  --ca "$CA" --pin "$PIN" --status "$STATUS" --membership "$MEMBERSHIP" \
  --socket "$WEB_SOCKET" --web-uid "$WEB_UID" "${source_args[@]}"
```

默认沿用受信部署的 MQTTS，可通过 `--wss` 选择 WSS。可选 `--stun` 只接受运维配置。`--local` 用于签发给 localhost 的隔离测试。只在邀请、协商和恢复时短暂使用 MQTT。健康连接继续使用已验明路径的 WebRTC DataChannel，通过它做目录核对、摘要读取和授权失效通知。没有音视频轨道、历史查询、MQTT 业务转发或中继回退。

## 生命周期和运维

- 同主体证明限定明确的一对证书和本机归属。身份状态清单沿用 M1 签名和单调序号，24 小时过期。发放端定期执行 `python -m store_link.authorize publish "$ISSUER" "$OUTBOX/status.bin"`，建议由发放机的定时任务每 6 小时运行，原子更新的输出文件仅供受信运维通道分发。由运维通道在两端将新清单原子替换至 `$STATUS`。节点在运行中自动验签、拒绝回退并重新核验。距离清单到期不足 6 小时时，打开或刷新「客流共享」可看到预警。发放端和分发渠道是外部运维依赖。未配置自动分发时只支持当前清单期间的试点。清单过期、身份撤销或失去授权时停止交付。本机身份仍有效但配对证明失效时，管理员可以在目录中解除失效配对。
- 首次业务授权截止时间为签发邀请起七天，以最终确认时点计算可见窗口。仅允许读取最近已结束且完整位于授权范围内的五分钟窗。按北京时间显示，单位为人次，重复通过可能多次计入。整窗规则与状态见[本机客流接口](../camera-edge/sharing.md)。缺测不展示 0。相同窗口的迟到修订替换旧结果。
- A 可暂停、恢复、续批、解除。B 可移除本地关系。单端删除不会替对端删除其本地记录，对端需清理旧记录后再重新配对。提前续批保持连续起点，恢复或过期续批只开放新窗口。设备、标定或绑定变更后旧引用不可用。
- 活动连接中 B 每五秒复核授权，暂停后 A 停发并立即通知。断连清除显示，显示许可最多十五秒，不能跨窗或超过签名清单、授权截止时间。读数在显示许可临近到期、进入新窗口或手动刷新时重新请求。已有申请或配对时，页面目录不再查询本机的候选门线。网络中断时对端清屏依赖其本地许可。已看过的内容无法收回。
- 手动停用本机优先落盘，暂停所有发出及接收的授权，取消未提交申请和后台恢复，释放控制连接和 MQTT。再次启用需要重新确认及逐项恢复。普通进程重启仅自动恢复仍处于启用状态且身份有效的关系。保留签名清单、配对凭据、授权库及最低序号文件，禁止单独回滚旧数据库。整机历史快照的回滚需要发放端撤销旧身份并重新激活。
- 回滚时先在「客流共享 → 本机互联设置」关闭双方互联，确认远程数据停发和套接字释放，再停用节点与可选只读服务并解除工作台的套接字配置。保留审计与撤销记录。本地工作台、监控、分析和补传独立运行。

## 复核

网络测量和测试依赖见[隔离网络验收](network.md)。在仓库根设置 `PYTHON` 为上述绝对解释器路径，保留部署部分的 `PYTHONPATH`，`TRAFFIC_PYTHON` 使用已装好 P1 依赖的解释器。双端真实联调使用两个无默认路由的临时 Linux 网络命名空间及 Mosquitto，创建独立的受限身份和合成客流。需要本机允许通过 sudo 创建隔离命名空间，不使用云端账号。

```bash
export PYTHON TRAFFIC_PYTHON
export PYTHONPATH="$PYTHONPATH:$PWD/scripts/store-link/tests"
# 开发环境中另外安装 mypy 和 Ruff 后可复核源码及测试
MYPYPATH="$PYTHONPATH" "$PYTHON" -m mypy --strict scripts/store-link/src/store_link scripts/store-link/tests
"$PYTHON" -m ruff check scripts/store-link
"$PYTHON" -m ruff format --check scripts/store-link
"$PYTHON" -BP -m unittest discover -s scripts/store-link/tests -v
export COORDINATOR="$PWD/scripts/store-link/tests/test_service.py"
peer="$PWD/scripts/store-link/tests/test_service_peer.py"
lab="$PWD/scripts/store-link/tests/test_network.sh"
bash "$lab" "$peer"
# 等到首个获准自然窗口，实际耗时约五至十分钟
SERVICE_WINDOW=1 bash "$lab" "$peer"
# 另在隔离副本中构建工作台后运行双端浏览器回归
BROWSER_TEST="$PWD/e2e/federation.sh" bash "$lab" "$peer"
# 在自然窗口实测页面上的读数、30 次重新打开摘要和停发清屏
SERVICE_WINDOW=1 BROWSER_TEST="$PWD/e2e/federation.sh" bash "$lab" "$peer"
```

浏览器双端测试创建临时管理员及临时凭据，避免在真实门店目录运行。真实异地 NAT444 验收保留在 R0-M7。
