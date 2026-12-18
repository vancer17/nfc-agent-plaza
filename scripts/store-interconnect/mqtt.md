# 门店互联 P2-R0-M0 与 M1

本页验证杭州 EMQX Serverless 的 MQTT 5 登录、离线账户发放、三节点主题隔离、密码轮换和停用。已有两台激活设备时可直接进入 [M2 双端配对](pairing.md)。操作时间用北京时间 UTC+8，超时用单调时钟。

## 独立环境

从本目录执行。使用 Linux x86_64 和 CPython 3.13。MQTT 与邮件试验各有独立的依赖和测试入口。整个实验目录应位于仓库外的受控本机文件系统。命令示例将模拟的三台设备与发放端放在同一台测试机，实际设备不得持有发放端私钥和整池账户。

```bash
umask 077
ulimit -c 0
export PYTHONPATH="$PWD/src" PYTHONDONTWRITEBYTECODE=1
D="$(mktemp -d "$HOME/plaza-m01.XXXXXXXX")"
CA=/path/to/emqxsl-ca.crt
# 首次配置时在本机 broker-host.txt 写入受信的杭州实例完整域名，仅一行，不含协议和端口。
# 此文件已被 Git 忽略，设备、转接器和签发端必须指向同一个部署。
HOST="$(cat broker-host.txt)"
python3.13 -m venv "$D/venv"
PY="$D/venv/bin/python"
"$PY" -m pip install --require-hashes --only-binary=:all: -r requirements-mqtt.txt
PYTHON="$PY" ./isolated.sh 45 -m unittest discover -s tests/mqtt -v
"$PY" -m plaza_mqtt tls --ca "$CA"
```

`isolated.sh` 需要本机 sudo 和网络命名空间。没有该条件时也可直接运行 `"$PY" -m unittest discover -s tests/mqtt -v`。测试只使用随机合成账户。`tls` 对两个端口检查可信链、错误主机名与空信任库，只有 `m0` 同时验证应用协议。目标地址固定，禁止用命令行或环境变量传递 MQTT 密码。

## 控制台与发证

只对隔离的实验部署执行。全局拒绝会影响其他用户。检查高优先级的客户端 ID、用户名规则和已有的全局规则，确认没有提前放行。按表中顺序在「访问控制 → 客户端授权 → 全部用户」添加。参见 [EMQX 默认授权](https://docs.emqx.com/zh/cloud/latest/deployments/default_authz.html)。

| 顺序 | 主题 | 动作 | 权限 |
| --- | --- | --- | --- |
| 1 | `plaza/v1/${username}/+/+` | 发布 | 允许 |
| 2 | `plaza/v1/+/${username}/+` | 订阅 | 允许 |
| 3 | `#` | 发布 & 订阅 | 不允许 |

```bash
"$PY" -m plaza_mqtt generate "$D/accounts.csv"
"$PY" -m plaza_mqtt enroll init "$D/issuer" "$D/accounts.csv" "$HOST"
for name in A B C; do
  "$PY" -m plaza_mqtt enroll request "$D/$name" "$HOST"
  "$PY" -m plaza_mqtt enroll issue "$D/issuer" "$D/$name/request.json" "$D/$name.bin"
  "$PY" -m plaza_mqtt enroll activate "$D/$name" "$D/issuer/issuer.pub" "$D/$name.bin"
done
```

将生成的 CSV 按[默认认证模板](https://docs.emqx.com/zh/cloud/latest/deployments/default_auth.html)导入「客户端认证」，只留一份权威发放台账，清理导入中转文件。批次内按首行起依次独占分配。不可将同一批账号交给第二个发放端重新初始化。

- `request` 本地生成独立签名密钥、加密密钥、安装随机数和签名申请。操作员通过可信渠道核实申请归属，设备独立核对 `issuer.pub` 的来源。首次受信公钥不能由不可信的激活文件自行指定。
- `issue` 使用目录锁和原子快照提交独占绑定，重复请求只取回已分配密文。使用 Ed25519 签名，按 [HPKE](https://cryptography.io/en/latest/hazmat/primitives/hpke/) 的 X25519、HKDF-SHA256、AES-256-GCM 套件加密给目标设备。`activate` 检查签名、安装请求、接收密钥和单调版本。导入失败后可重试同一文件。
- `issuer.key` 包含签发私钥和台账密钥。密钥与密文均在本地私有目录内，整机失陷仍可能泄密。设备使用 `device.key`、`identity.json` 和 `account.json`。MQTT 登录只证明账户和路由权限，对端身份由 [M2](pairing.md) 另行验证。禁止提交这些文件、CSV 或二进制激活文件。

## 真实验证

```bash
"$PY" -m plaza_mqtt m0 --ca "$CA" "$D/A/account.json"
"$PY" -m plaza_mqtt acl --ca "$CA" "$D"/{A,B,C}/account.json
```

- M0 在 8883 MQTTS 和 8084 WSS `/mqtt` 分别测试，包括匿名、一次随机错误密码、正确凭据重连。只在获准测试账户上执行。`login` 和 `denied` 分别要求双端口明确允许和拒绝，超时不算拒绝。用 `preferred` 验证首选 8883 和连接超时、拒绝连接或路由不可达时的单次 WSS 登录。证书、主机名或认证错误直接失败。此行为只在实验工具中启用。
- M1 的 A、C 走 MQTTS，B 走 WSS。随机标记每次独立，订阅成功后才发布。Clean Start 开启，会话过期为零，默认不保留，普通消息 30 秒过期。保留负例与遗嘱 10 秒过期，主题含独立随机标签。接管测试只用本轮新建的客户端标识。
- 核查 B 正常收到而 C 未收到，C 始终有合法收件对照。禁止标记会持续观察至会话退出。杭州实例还要求越权订阅、冒名发布、系统测试过滤器及兜底规则明确返回 135。遗嘱采用正反例实收判定。脱敏回执只含时间、事件、耗时、状态和原因码，失败为非零退出。
- `+` 可匹配空层，合法账户也可能向他人投递。聚合订阅验证同时检查 Broker 交付与 Inbox 对完整方向、标签和保留位的过滤。该过滤仅用于已登记关系的实验，不能代替加密、验签或业务授权。相同 Client ID 可能使先前连接离线，所有日常连接使用新随机值。
- [Android 验证](android/README.md)使用临时回环端口。给 `m0` 同时传 `--tcp-via 端口 --wss-via 端口`，两种传输都从手机出网。给 `acl` 仅传 `--wss-via 端口`，A/C 用开发机，B 经手机。TLS 及 MQTT 客户端均运行在开发机。只记录经核实的手机网络类型。
- 回环对照可加 `--local --tcp-via 端口 --wss-via 端口`，必须提供具备 localhost 证书的专用模拟 Broker 和独立合成凭据。该模式允许订阅成功但投递被过滤，不能当作杭州实例通过的证据。

## 轮换及停用

```bash
cp -n "$D/C/account.json" "$D/C/initial.json"
"$PY" -m plaza_mqtt generate "$D/rotate-c.csv" --rotate "$D/C/account.json"
"$PY" -m plaza_mqtt watch --ca "$CA" "$D/C/account.json"
```

出现 `waiting_for_operator` 后，在控制台仅将 C 更新为轮换表内的新密码，再按用户名踢除已在线的 C。`watch` 默认等待 600 秒，支持 `--seconds 10..900`。断线本身不能证明管理员踢除，必须配合操作记录和旧凭据明确被拒。若先断线后修改，更新后单独重跑 `denied`。

```bash
"$PY" -m plaza_mqtt denied --ca "$CA" "$D/C/initial.json"
"$PY" -m plaza_mqtt enroll rotate "$D/issuer" "$D/C/request.json" "$D/rotate-c.csv" "$D/C-v2.bin"
"$PY" -m plaza_mqtt enroll activate "$D/C" "$D/issuer/issuer.pub" "$D/C-v2.bin"
"$PY" -m plaza_mqtt login --ca "$CA" "$D/C/account.json"
"$PY" -m plaza_mqtt acl --ca "$CA" "$D"/{A,B,C}/account.json
```

停用时再启动 `watch`，在控制台仅停用或删除该专用测试账户，踢除仍在线的同名用户。再执行以下命令验证旧设备无法重新登录，其他节点不受影响。

```bash
"$PY" -m plaza_mqtt enroll revoke "$D/issuer" "$D/C/request.json"
"$PY" -m plaza_mqtt denied --ca "$CA" "$D/C/account.json"
"$PY" -m plaza_mqtt login --ca "$CA" "$D/A/account.json"
"$PY" -m plaza_mqtt login --ca "$CA" "$D/B/account.json"
```

离线撤销阻止该槽位重发或再分配。单独执行它不能停用云账号、撤回先前下发的文件或切断既有连接。试验完毕后清理敏感中转文件、结束临时转接与本地测试 Broker，保留受限台账及必要的脱敏记录。
