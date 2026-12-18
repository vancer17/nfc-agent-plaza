# 门店互联 P2-R0 验证工具

MQTT 实验使用独立环境，按以下顺序验证。

| 阶段 | 操作 |
| --- | --- |
| M0、M1 | [登录、离线发证、ACL 隔离、轮换与停用](mqtt.md) |
| M2 | [二维码和链接邀请、双端核对、加密信令与状态恢复](pairing.md) |
| M3 | [短时 MQTT 协商、WebRTC 直连与合成查询](direct.md) |
| M4 | [控制通道复用、心跳与按需合成视频](control.md) |
| M5 | [分档恢复、双端重启与换网](recovery.md) |
| M6 | [总部多店恢复、聚合订阅与公平调度](fleet.md) |

以下内容仅适用于原邮箱与 WebRTC 实验。该实验独立验证配对、邮箱投递和数据通道，只做固定的模拟客流问答。两套工具均未接入工作台鉴权、业务数据库或摄像头，无需开放公网入站服务。M4 可选的合成视频只在隔离试验中生成。

## 环境

在本目录使用 Linux x86_64、CPython 3.13。网络隔离实验另需 iproute2、util-linux、sudo 和创建网络命名空间的权限。安装一个独立环境，凭据和运行时保存在仓库外。

```bash
umask 077
python3.13 -m venv /path/to/venv
export PYTHON=/path/to/venv/bin/python
export PYTHONPATH="$PWD/src"
"$PYTHON" -m pip install --require-hashes --only-binary=:all: -r requirements.txt
"$PYTHON" -B -m interconnect probe
```

`probe` 检查 QQ 和网易 163 的 IMAPS、SMTPS、证书和登录前能力，无需账号。服务商可在登录后改变 CAPABILITY，单凭这一项不能判断投递速度。

模拟邮箱及真实互投需要 Java 21 和固定版本的 GreenMail Standalone。使用 JAR 前核对摘要。

```bash
export JAVA_BIN="$(command -v java)"
export GREENMAIL_JAR="$(mktemp --suffix=.jar)"
curl -fsSL https://repo.maven.apache.org/maven2/com/icegreen/greenmail-standalone/2.1.18/greenmail-standalone-2.1.18.jar -o "$GREENMAIL_JAR"
printf '%s  %s\n' 8f019f365616fd530a0ca68460a29bd65df646301f89ac4b762981813f0d1387 "$GREENMAIL_JAR" | sha256sum -c -
```

## 离线回归

使用可通过 `sudo -n` 创建临时网络和 PID 命名空间的普通用户。脚本在执行测试、Java 和 Python 前降权，测试结束回收临时目录。宿主机路由和防火墙保持原样。

```bash
./isolated.sh 45 -m unittest discover -s tests -v
./lab.sh 30
./lab.sh 1 poll
./isolated.sh 100 tests/mirror_smoke.py "$JAVA_BIN" "$GREENMAIL_JAR"
./isolated.sh 135 tests/mirror_smoke.py "$JAVA_BIN" "$GREENMAIL_JAR" idle-gap
./tests/field_netns.sh
```

- `lab.sh` 在无外网的命名空间中给两个独立 Core 进程提供模拟邮箱。每轮更换发起方向并重建 PeerConnection，第 3 轮暂停接收约 650 毫秒后补收。代理仅统计发出 IDLE 命令的连接数量。额外的 `poll` 场景关闭一端 Core 的 IDLE，在等待期间有限次刷新模拟邮箱 I/O。
- `mirror_smoke.py` 使用两套 GreenMail 模拟服务商和临时镜像，分别走 IDLE 与轮询。验收复制数、未读状态和清理。可选的 `idle-gap` 维持镜像运行，在配对后等待 69 秒再提交下一次呼叫，验证空闲会话自动刷新。
- `field_netns.sh` 分别在两个网络命名空间运行两个 Python 进程。中间仅连接一对无默认路由的 IPv6 虚拟网卡，用两个私有目录模拟受信文件传递。
- 以进程退出码、`query` 条数和最终 `complete` 一起验收邮箱试验。仅出现 `datachannel` 说明模拟查询已完成，仍需检查 `CallEnded` 和资源回收。现场基线以双方均输出 `field_query` 为准。

## 真实邮箱

必须使用两个由操作员控制的专用测试账号，先确认服务商允许相应自动通信。地址限定为 qq.com 与 163.com。仅在两个账号之间发送配对、建连和结束所需的协议邮件。不要与常用邮箱或其他收信客户端共用。运行时需要当前非 root 用户独占的 `/run/user/<uid>`。

启用两侧 IMAP/SMTP，按本机终端提示输入账号与客户端授权码。不要将输入值放入命令行、环境变量、仓库和聊天。以下方式二选一。

1. 使用一次性授权时执行 `"$PYTHON" -B -m interconnect authorize`，随后选择 `login` 或 `live` 其中一条执行。授权读取即移除，超过一小时拒绝使用。未使用的文件可用 `rm -- "/run/user/$(id -u)/plaza-mail.grant"` 清理。
2. 在受控开发机上显式保存时执行以下命令。已有授权时跳过第一行。保存文件是本机明文，父目录 0700，文件 0600，程序不会覆盖已有文件。仅 `--saved` 读取它。

```bash
"$PYTHON" -B -m interconnect authorize --save
"$PYTHON" -B -m interconnect login --saved
# 下行会真实发信，仅在有互投许可时手工运行一次
"$PYTHON" -B -m interconnect live --saved
```

`login` 只登录并检查收发能力。IMAP 使用 993、SMTP 使用 465，均强制 TLS 和证书校验。登录后声明 IDLE 的端点还须完成 IDLE 与 DONE。登录失败时不发起配对。删除开发授权可用 `rm -- "$HOME/.local/state/nfc-agent-plaza/p2-r0/mail.auth"`，撤销客户端授权码须在邮箱服务商处完成。

`live` 会先进行登录检查，随后只运行一轮。163 生成原生 SecureJoin 邀请，QQ 在同一受控进程内导入。双端确认联系人后，QQ 发送 Offer，163 返回 Answer。两端通过原生 Calls 传递标准 SDP。协议还会产生握手、确认、结束邮件以及可能的重试。不要循环执行真实试验。

服务商 INBOX 仅以 EXAMINE 打开。收件端先读取末条 UID 作为基线，仅读取新增邮件的必要头部。声明 IDLE 时等待通知并定期补查，否则每 2.5 秒轮询。匹配对端和 PGP 加密类型后才按 UID 读取原文，使用 BODY.PEEK 保持未读状态。每端本轮最多检查 20 封新增邮件，单封最多 128 KiB。外部只读连接中断至多重连一次，沿用本轮进度。UIDVALIDITY 改变、已处理序号错位或本地写入结果不明时停止。

匹配消息原样交付给回环地址上的临时 GreenMail IMAP。上一次确认 SMTP 提交成功后，如空闲达到 20 秒，等待空档或新呼叫前最多刷新一次 Core 邮件 I/O。发现错误或退避事件时交由 Core 自行处理。Core 使用随机的本地 IMAP 密码和服务商 SMTP 凭据，检查实际传输配置，关闭自动新增传输。Core 事件中的 `ImapMessageDeleted` 只作用于本地副本。外部邮件需自行管理留存，服务商仍可观察通信元数据。请勿开启原始协议调试和转储。

媒体进程被限制在无外网的独立命名空间，只传递测试网候选。不使用 STUN、TURN 或真实摄像头。父进程逐份核对 SDP 原件、单聊引用、时限和重复消息，再将收到的描述交给媒体进程。每轮本地身份与回环邮箱使用后清除。此模式不能证明异地打洞成功。

## 独立线路基线

`stun` 只尝试操作员指定的一台 STUN 服务器。每次重新收集，按 `public_reflexive` 报告可发布的公网反射候选数，不输出地址。解析到保留、私网或本机地址时拒绝执行。遇到合成 DNS 地址，请在受信网络核实解析结果，工具不自动切换 DNS 服务。

```bash
"$PYTHON" -B -m interconnect stun stun:stun.cloudflare.com:3478
"$PYTHON" -B -m interconnect stun stun:stun.l.google.com:19302
```

`field` 用于在两台已互信主机上单独验收 ICE 和 DataChannel，需另备经过身份核验和加密的快速文件传输通道。此入口不登录邮箱，不校验门店身份。禁止导入公开、转发或来源不明的文件。SDP 包含可连接的地址、短期 ICE 凭据和证书指纹。

1. 在两端分别执行 `umask 077` 和 `slot=$(mktemp -d)` 创建本轮独占空目录。先在接收端运行 `"$PYTHON" -B -m interconnect field answer "$slot"`，再在发起端运行 `"$PYTHON" -B -m interconnect field offer "$slot"`。已有公网单播地址时可直接测试。需要 STUN 时分别追加 `--stun stun:HOST:PORT`。
2. 等待两端都输出 `field_ready`。发起端输出 `field_publish` 后，将其 `offer.sdp` 经上述保密信道传至接收端目录的临时文件，设为 0600，再在该目录原子改名为 `offer.sdp`。接收端发布 `answer.sdp` 后反向执行同一操作。等待文件上限 120 秒，接收端发布 Answer 后通道校验仅等 10 秒，需提前准备好传输命令。
3. 双方均应出现 `field_query`，包含选中的实际候选类型与模拟值 12。此处耗时从各端开始检查通道算起，未包含人工传递时间。程序清理自己发布的文件。各端删除收到的副本后，用 `rmdir -- "$slot"` 清理本轮目录。

## 复用组件

[Chatmail Core](https://github.com/chatmail/core/tree/v2.71.0) 管理加密、SecureJoin、原生呼叫和 SMTP 队列。[IMAPClient](https://github.com/mjs/imapclient) 和 [GreenMail](https://greenmail-mail-test.github.io/greenmail/) 用于收信兼容实验。[aiortc](https://github.com/aiortc/aiortc) 和 [aioice](https://github.com/aiortc/aioice) 建立纯数据通道。升级后需复测候选对、原生 RPC 事件及 IDLE。
