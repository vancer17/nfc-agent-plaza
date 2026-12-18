# 门店互联 P2-R0-M2 双端配对

此命令行实验验证两个已激活节点如何建立一条单向、可核对的关系。A 提供合成资源 `m2-synthetic`，B 接收。授权范围固定为客流摘要只读 `traffic.summary.read`，自生成邀请起有效七天。没有注册业务处理器，不访问工作台、门店数据库或摄像头。

## 准备

沿用 [M0、M1 环境和发证步骤](mqtt.md) 中的 `D`、`PY`、`CA` 和已激活的 A、B。已有账户时跳过初始化和云端配置。从本目录运行。以下同机示例便于实验复现。分机使用时，发放端只分发独立核实过的 `issuer.pub` 和最新签名清单，设备只持有自己的激活目录。发放端私钥和整池凭据留在控制方。

```bash
umask 077
ulimit -c 0
export PYTHONPATH="$PWD/src" PYTHONDONTWRITEBYTECODE=1
"$PY" -m pip install --require-hashes --only-binary=:all: -r requirements-mqtt.txt
PYTHON="$PY" ./isolated.sh 75 -m unittest discover -s tests/mqtt -v
RUN="$(mktemp -d "$D/m2.XXXXXXXX")"
"$PY" -m plaza_mqtt enroll status "$D/issuer" "$RUN/status.bin"
```

`status` 只读取发证台账，签发包含部署、序号与当前有效身份摘要的离线清单。它不查询云控制台。清单有效期 24 小时，设备需校时，允许签发时间最多领先 3 秒。轮换、停用后须同步更新发证台账，再生成新清单并由双方加载。使用新文件名，旧清单不能覆盖本机已接受的较新序号。设备未收到更新前，旧清单可用至过期。过期后拒绝新的配对和关系读取。刷新不延长共享期限。此机制用于试验，尚无自动分发与在线即时撤销。

已完成配对的双方可使用同一恢复编号进入 [M3 直连验证](direct.md)。

## 自动验证

同机实验中在当前 Bash 终端定义下列参数。交互式测试的两个终端也需使用同一组路径，分机时改为各自的本地输入路径。

```bash
options=(--ca "$CA" --issuer "$D/issuer/issuer.pub" --status "$RUN/status.bin")
"$PY" -m plaza_mqtt pair trial "${options[@]}" "$D/A" "$D/B"
"$PY" -m plaza_mqtt pair trial "${options[@]}" "$D/A" "$D/B" --lose-result
```

`trial` 只在新建临时目录内模拟双方管理员，核对两种邀请载体，重载状态验证双端生效，撤销并清理试验关系。第二条命令在 A 提交后主动不发最终回执，关闭两个会话，重载双端账本并用新挑战恢复。观察 `recovered`、`trial_complete` 及退出码 0。MQTTS 8883 与 WSS 8084 在本实验分别分配给 A 和 B，验证双向互通。使用本地回环实验 Broker 时另加 `--local --tcp-via 28883 --wss-via 28084`，配套使用本地 CA、签发根和绑定 localhost 的独立测试身份。

## 双终端核对

1. A 在交互终端启动邀请。收到订阅确认后输出 `invitation_ready`。文件名可使用 `.png` 二维码或 `.link` 本地链接，两者任选其一。每次使用新文件名。

   ```bash
   "$PY" -m plaza_mqtt pair offer "${options[@]}" "$D/A" "$RUN/invite.png"
   ```

2. B 经带外渠道接收原文件，放入私有目录并保持权限 0600。在第二个终端使用本地文件路径运行。实验直接解析文件，没有注册浏览器协议或手机扫码入口。

   ```bash
   "$PY" -m plaza_mqtt pair join "${options[@]}" "$D/B" "$RUN/invite.png"
   ```

3. 双方核对节点标识、授权方向、资源和北京时间截止点，通过独立可信通话或当面逐组核对五组指纹。先由 A 输入从 B 核实的指纹，B 收到加密收据后再输入从 A 核实的指纹。指纹不符或直接回车会拒绝并尝试通知对方。只有两端均报告 `paired` 才算完成。人工核对必须独立于传递邀请的渠道，工具无法替操作者确认人的真实身份。

4. 邀请五分钟有效，过期、取消或来源进程中止后未提交的邀请无法继续审批。核对界面一次处理一名申请者，遇到陌生申请时取消，重新生成新邀请。文件含一次性秘密，使用后清理两端副本，禁止提交、记录完整链接或转发截图。临时邀请和本地配对状态应放在仓库外。

## 只恢复已提交的结果

A 已提交且 B 处于待确认时，使用两端交互终端显示的同一恢复编号。A 先执行第一条，显示 `status_ready` 后 B 在 60 秒内执行第二条。两端都报告 `status_complete` 表示恢复完成。

```bash
"$PY" -m plaza_mqtt pair answer "${options[@]}" "$D/A" "$REFERENCE"
"$PY" -m plaza_mqtt pair recover "${options[@]}" "$D/B" "$REFERENCE"
```

编号只用于本地查找。B 以新的随机挑战查询已提交的同一关系，旧回执不能完成本次确认。尚未提交、已撤销、授予范围已过期或身份版本变化均无法通过恢复开通。A 未完成提交时需重新邀请。网络中断可能使对端收不到取消通知，等待有期限，可主动退出。

## 信任边界

- 邀请采用固定格式 `plaza://pair/v1#<JWS>`，含签名身份证明、标签、随机数、一次性秘密、时限和范围摘要。链接可被持有人读取，持有链接不会直接激活关系。Broker、CA 和签发根由本地配置固定。
- 使用 joserfc 对信令先做 [JWS](https://www.rfc-editor.org/rfc/rfc7515.html) 签名，再做 [JWE](https://www.rfc-editor.org/rfc/rfc7516.html) 加密。固定 Ed25519、X25519 ECDH-ES 和 A256GCM。签名绑定收件人证明、部署、精确主题、回复主题、请求号、消息号、动作、时限与载荷。核对指纹绑定双方证明、邀请、随机数及授权范围。拒绝外部密钥、重复字段、算法切换及非规范编码。长期接收私钥失陷时，不承诺过去的信令密文前向保密。
- 复用 M1 静态 ACL。邀请与新关系标签独立随机生成。A 初始订阅邀请标签后在本地收窄到选定的发件人，关系只用精确主题。MQTT 5 短会话，QoS 1、不保留、会话过期为零，消息有效期 30 秒，密文最大 16 KiB。检查 Response Topic、Correlation Data、当前阶段及重复消息。Broker 仍可观察网络地址、随机账号、主题关联、时间、频率和长度。
- A 在文件锁内预留唯一申请。B 验证收据并订阅新关系主题，人工核对后写入待确认记录，再发送签名确认。A 收到有效确认后原子提交，B 收到匹配当前挑战的最终结果后才激活。节点各自的 `pair-state/` 保存 AES-GCM 认证加密的账本和独立本机密钥，权限分别为目录 0700、文件 0600。未完成的审批上下文只在内存中。已消费和撤销记录保留至共享到期。清单防回退依赖完整的本地状态，无法抵御整机失陷或全盘快照回滚。
