# P2-R1 双节点网络层与隔离验收

本文说明两个独立 Linux 网络命名空间内的加密信令和 WebRTC 控制通道。业务授权由上层工作台及来源节点另行核验。

## 连接生命周期

- [Network](src/store_link/network.py) 只在调用建连时加载本机身份、签名清单和已提交的配对。每轮复核配对、固定的 Broker 路由和本机 MQTT 账号。复用 [R0 公共窗口](../store-interconnect/recovery.md)及发布限流。人工重试只唤醒对应的本端待办，手动停用由调用方取消拨号并关闭活动连接。
- [Handshake](src/store_link/net_signal.py) 只订阅当前关系的精确收件主题。双方各用独立账号，使用签名和加密的挑战及协商描述。A 在核对原配对和签名后可以重发已提交的最终状态。业务连接有独立握手上下文，拒绝与试验通道混用。
- [Link](src/store_link/net_link.py) 在核对实际 ICE 路径、DTLS 指纹和双端 READY 后开始工作。每条消息核对连接摘要、方向、序号和时限。业务消息最大 16 KiB，接收队列最多四条。心跳独立于业务请求。链路中断时清空尚未交付的结果。重新建连使用新的挑战，不重放原查询。
- 控制通道可在 MQTT 释放前开始查询。正常情况下约三秒释放本轮信令，提前关闭则立即回收。操作结束前等待正在进行的同步网络调用清理。暂停或授权过期时，由应用层只保留必要的授权状态核对。停用、解除或身份失效时必须停止交付和自动重连。

## 复现

在项目根目录使用 Linux x86_64、已同步的系统时钟和安装了 [R1 依赖](requirements.txt) 的 Python 3.13 虚拟环境。测试入口依赖 OpenSSL、Mosquitto 和 mosquitto_passwd、iproute2、util-linux、systemd-socket-activate 及 systemd-socket-proxyd。以普通用户启动，使用免密 sudo 在临时 PID 与网络命名空间内配置 veth，业务进程、Broker 和代理均降权运行。若使用解包的 Mosquitto，可将 MOSQUITTO_ROOT 指向包含 usr/sbin/mosquitto 的目录。

```bash
export PYTHON="$(command -v python3)"
export PYTHONPATH="$PWD/scripts/store-link/src:$PWD/scripts/store-interconnect/src"
"$PYTHON" -BP -m unittest discover -s scripts/store-link/tests -p 'test_network*.py'
scripts/store-link/tests/test_network.sh
scripts/store-link/tests/test_network.sh scripts/store-link/tests/test_network_scale.py
```

[隔离入口](tests/test_network.sh) 生成一次性 CA、localhost 证书、账号、ACL、离线签发根及两个设备身份，退出后清理临时目录。A、B 均无默认路由，B 通过本地 TCP 代理透明转发 TLS。两端均访问 localhost:8883，数据走独立 IPv6 veth。默认运行上限 120 秒，规模验收上限 360 秒。测试不读取现有门店数据、摄像头或云端账号。

## 验证范围与计时

[双端联调](tests/test_network_peer.py)覆盖等待 MQTT 对端时取消、重入拒绝、阻塞读取中断、重复关闭、丢失最终配对回执后恢复、控制通道重建、Broker 停机后心跳与双向消息，以及撤销配对后拒绝旧连接继续发包。取消时检查 Paho 回调线程是否退出。

[连接测试](tests/test_network_scale.py)使用合成请求，核查 IPv6 直连路径、心跳和双方释放 MQTT 的情况。接收端使用单调时钟记录毫秒数，按最近秩计算分位数。每项报告计划数、完成数、P50、P95 和最大值，异常时记录失败阶段并停止。

| 测项 | 起点 | 终点 |
| --- | --- | --- |
| 新建 | 双端就绪后，接收端开始建连 | TLS、MQTT、协商及控制通道握手完成，收到首份答复 |
| 恢复 | 接收端请求来源端主动关闭通道 | 感知断连并重新协商，收到新通道答复 |
| 复用 | MQTT 释放后，发送各自独立的查询 | 收到与当次请求匹配的答复 |

测量范围限于单机隔离环境，不包含工作台登录、页面渲染、P1 结算和业务查库。主动关闭通道不覆盖静默丢包导致的完整心跳超时。公网、移动网络和 NAT444 需要在相应拓扑下单独验证。
