# 门店互联 P2-R0-M3 直连验证

本阶段在一条已确认的单向共享关系上验证一次完整的建连和合成查询。A 是数据来源，B 只能发起固定的 `getSampleCount` 查询，预期结果为合成值 12。两端都退出后释放连接。

## 环境

从本目录运行。沿用 [M1](mqtt.md) 的 `D`、`CA`、两份激活身份和 [M2](pairing.md) 的最新签名清单。设备各自固定发证公钥。轮换、停用或清单过期后按 M2 说明刷新。不要向设备分发签发私钥或凭据池。Linux x86_64、CPython 3.13，依赖与原邮箱环境隔离。

```bash
umask 077
ulimit -c 0
export PYTHONPATH="$PWD/src" PYTHONDONTWRITEBYTECODE=1
python3.13 -m venv "$D/m3-venv"
export PYTHON="$D/m3-venv/bin/python"
"$PYTHON" -m pip install --require-hashes --only-binary=:all: -r requirements-direct.txt
./isolated.sh 75 -m unittest discover -s tests/direct -v
./isolated.sh 75 -m unittest discover -s tests/mqtt -v
```

## 用已有的 M2 关系

每台设备设置本地路径 `DEVICE`、`PIN`、`STATUS` 及 `CA`，使用 M2 输出的恢复编号 `REFERENCE`。来源方设置 `SIDE=A`，接收方设置 `SIDE=B`。两个进程尽量同时启动。A 固定连接杭州 MQTTS 8883，B 使用同一部署的 WSS 8084。无需改动 ACL。

```bash
"$PYTHON" -m plaza_mqtt direct run --side "$SIDE" --reference "$REFERENCE" \
  --ca "$CA" --issuer "$PIN" --status "$STATUS" "$DEVICE"
```

- 不传 STUN 时只发布可用的公网主机候选。需要反射候选时，在本机指定一组获准使用的 `--stun stun:主机:端口`。每轮重新建连。解析采用操作系统的 DNS，解析出私网、合成地址或本机地址时拒绝，不切换解析器。
- 可在上述命令中加入 `--manual "$EXCHANGE"`，绕开 MQTT，双端各自使用本轮新建的 0700 目录。按 `direct_file_ready` 依次交接 `hello.bin`、`welcome.bin`、`offer.bin`、`answer.bin`。先写临时文件再原子改名，权限 0600，单步等待 15 秒。文件只含关联号和密文，结束后删除。试验脚本用共享的受限目录自动交接，避免人工复制超时。
- 两端需要相同的交换方式。文件模式与 MQTT 的摘要独立。单机转接参数 `--via` 只调整 MQTT 的下一跳，无法改变 ICE 的 UDP 出口。

## 实验脚本

脚本由普通用户启动，利用免交互 sudo 建立临时隔离网络，在降权后执行端点。每次新建私有目录，用指定的两套专用身份通过 `direct prepare` 模拟 M2 双端确认。该命令仅为自动测试准备临时关系，正式的 `pair-state/` 不变。每轮启动两个新进程，结束时丢弃本次试验状态。两端共用同一受控开发机时使用以下命令。

```bash
credentials=(--ca "$CA" --issuer "$D/issuer/issuer.pub" --status "$RUN/status.bin")
devices=("$D/A" "$D/B")
tests/m3_netns.sh --cloud --manual "${credentials[@]}" "${devices[@]}"
tests/m3_netns.sh --cloud "${credentials[@]}" "${devices[@]}"
tests/m3_netns.sh --cloud --block-udp "${credentials[@]}" "${devices[@]}"
```

`m3_netns.sh` 用两个无默认路由的命名空间和一对 veth 测试 IPv6。此时 `--cloud` 表示使用杭州身份与信令配置，搭配 `--manual` 时不联网。只转接固定 Broker 的 TCP 连接，端点自行验证 TLS。省略 `--cloud` 时需改用绑定 localhost 的独立身份、清单、本地 CA 和本地 Broker 的 28883、28084 端口。`--block-udp` 只在隔离网络丢弃 UDP，需双方报告 ICE 失败并观察到丢包计数才算负例通过。

真实双线路要求已授权的有线网和独立 USB 移动出口，先读 [Android 网络准备](android/README.md)。`PARENT` 为有线接口，`IFACE` 为未配置的 USB 网络共享接口。先确认手机无 VPN 且仅用移动数据。脚本使用各自 DHCP 提供的 DNS 和隔离的路由、UDP 出站限制，不修改宿主机默认路由。手机不接收设备密钥。每批可执行 1–100 轮，受 12 分钟网络寿命限制。

```bash
field=(--lan "$PARENT" --usb "$IFACE" "${credentials[@]}")
tests/m3_field.sh "${field[@]}" --manual "${devices[@]}"
tests/m3_field.sh "${field[@]}" --count 30 "${devices[@]}"
tests/m3_field.sh "${field[@]}" --ipv4-only --manual --stun "$STUN" "${devices[@]}"
tests/m3_field.sh "${field[@]}" --ipv4-only --stun "$STUN" "${devices[@]}"
```

有一端未完成时，双线路脚本保留两端阶段并返回非零。现场结束后恢复手机原 USB 设置，移除本次临时 udev 规则。禁止将真实身份、原始地址、协商文件或密钥写入项目及验收记录。

## 协商与故障定位

1. 双方读取有效关系、当前身份版本与授权有效期。较小节点 ID 唯一发起 Offer，读取方向由共享授权决定。关系锁覆盖本轮进程。HELLO 最多尝试四次，同一请求和挑战可重新签名，响应者只能重发同代次证明。
2. 复用 [M2 信令保护](pairing.md)。双方新挑战、请求、传递方式和原关系指纹绑定本轮。完整 Offer 和 Answer 分别核验签名、收件人、精确路由、时限、DTLS 指纹和 SDP，Answer 必须引用原 Offer 摘要。控制密文限制 16 KiB，协商密文限制 64 KiB，最多 16 个公告候选。
3. 仅协商一路 UDP 数据通道。去掉内网及关联地址，拒绝任意媒体、附加通道、域名候选、低端口、TCP 和 relay。选中路径须为获准的直接 UDP 候选对。每次收发检查实际端点、候选类型与真实 DTLS 证书，无法读取时拒绝交付。路径观测依赖固定版本 aiortc 和 aioice 的内部接口，升级需重新验收。
4. 双方交换绑定完整协商摘要与独立挑战的 READY、ACK，完成后关闭 MQTT，复核授权，才允许一次问答。每次发送前重新核对账本。无 TURN、邮件、明文或内网预览代理回退。需要复用和按需合成画面时，双方均按 [M4 操作说明](control.md) 显式选择控制模式。

| 事件或阶段 | 排查方向 |
| --- | --- |
| `authorization`、`busy` | 核对关系、签名清单、双方身份版本及是否已有协商进程 |
| `broker`、`contact`、`delivery` | 分别检查 Broker 建连、对端接触、密文投递与等待期限 |
| `stun_dns`、`no_candidate` | 检查本机受信配置和是否获得可发布候选 |
| `direct_negotiated` 后出现 `ice` | 双方分别核对是否均已完成协商，再检查 UDP 映射、路由和过滤 |
| `dtls`、`path`、`ready`、`sample` | 检查证书、实际路径、双向确认及问答阶段 |
| 双方 `direct_complete` | 核对同一轮的路径、释放标识和样例结果，单端成功不计入成功轮次 |
