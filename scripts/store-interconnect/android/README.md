# Android 移动链路与有线出口实验

## M3 的独立网络

在受控测试机上准备 iproute2、util-linux、BusyBox 的 udhcpc、nftables 和非交互式 sudo。两个节点各在一个终端运行。使用 USB 网络共享时还需 NetworkManager，使用 macvlan 时还需 systemd-id128。命令行只传本机文件路径，避免将邀请码、密钥或 SDP 内容放在参数中。

### A 端有线网络

若门店网络允许一台开发机使用额外的 MAC 地址与独立 DHCP 租约，可用 `--macvlan` 在有线父接口上新建临时子接口。将 `PARENT` 设为已经接通的以太网接口名，`A_SCRIPT` 设为受控测试脚本的绝对路径。从 `scripts/store-interconnect` 运行。

```bash
PYTHONPATH="$PWD/src" android/mobile_netns.sh --macvlan "$PARENT" /bin/bash "$A_SCRIPT"
```

脚本使用机器标识和父接口名派生稳定的本地管理单播地址，在同一父接口重复运行可复用 DHCP 租约。每个父接口同时只运行一份试验。父接口留在宿主，试验结束时删除子接口。使用相同机器标识的克隆机可能产生地址冲突，使用前应核实测试机具有独立标识。网络侧禁止附加 MAC 地址或禁止动态获取地址时，不能以此方式验证。

### B 端 USB 网络共享

WebRTC 的 STUN、ICE 和 DTLS 需要真实 UDP 出口。使用 `mobile_netns.sh` 将 Android USB 网络共享接口临时交给开发机上独立的 B 节点，A 继续使用原有线路。手机仅提供网络共享，两个进程及各自的凭据都留在开发机上。此拓扑包含手机网络共享这一跳，不能据此认定运营商一定使用 NAT444。

1. 先让 NetworkManager 忽略本次新增的 USB 网络共享接口，避免其在宿主机自动设置地址或路由。例如在共享前，为此次设备的 USB 接口准备临时 udev 规则。将下面的 `1-3:*` 换为本机实际匹配的 USB 端口及接口，使用 `/run/udev/rules.d/` 下的新规则文件，执行 `sudo udevadm control --reload-rules`。

   ```text
   ACTION=="add", SUBSYSTEM=="net", KERNELS=="1-3:*", DRIVERS=="rndis_host|cdc_ncm|cdc_ether", ENV{NM_UNMANAGED}="1"
   ```

2. 仅在手机已确认使用移动数据、关闭 Wi-Fi 和 VPN 时将结果标为移动网络。打开 USB 网络共享，核实新增接口名、驱动及 `nmcli -t -f DEVICE,STATE device status` 显示的 unmanaged 状态。若该接口已有全局地址或默认路由，暂停本次检查，先确认宿主的网络管理配置。
3. 从 `scripts/store-interconnect` 执行下列命令。把 `IFACE` 设为实际 USB 网卡名，`B_SCRIPT` 设为本机受控测试脚本的绝对路径。

   ```bash
   PYTHONPATH="$PWD/src" android/mobile_netns.sh "$IFACE" /bin/bash "$B_SCRIPT"
   ```

4. 脚本结束时关闭并归还网卡。关闭手机 USB 网络共享后移除本次新建的临时规则文件，并再次执行 `sudo udevadm control --reload-rules`。复核宿主原网络和 DNS。

### IPv4 诊断与出口边界

两种出口默认都使用当前网络提供的 IPv4 DHCP 地址、默认路由和 DNS，同时等待 IPv6 SLAAC。缺少 IPv4 租约或 DNS 时停止，暂不支持纯 IPv6 接口。独立检查 IPv4 STUN 时在最前面指定 `--ipv4-only`，只在试验命名空间内禁用测试网卡的 IPv6，并跳过 SLAAC 等待。

```bash
PYTHONPATH="$PWD/src" android/mobile_netns.sh --ipv4-only --macvlan "$PARENT" /bin/bash "$A_SCRIPT"
PYTHONPATH="$PWD/src" android/mobile_netns.sh --ipv4-only "$IFACE" /bin/bash "$B_SCRIPT"
```

脚本使用独立网络、挂载和 PID 命名空间。在执行受测命令前安装本命名空间的 nftables UDP 出站过滤，保留 DHCP 指定 DNS 的 UDP 53 端口，拒绝其他低端口、内网、共享地址、非单播及本机已分配网段等目标。应用层仍需验证 STUN 和远端候选。显示地址与默认路由齐备仅表明本地配置就绪，最终以实际选中的候选对和双向问答确认直连。

单次执行最多 12 分钟，可包含多轮试验。被测命令按原用户降权运行，保留 HOME 和 PYTHONPATH，清除代理环境变量，时区为北京时间。只在受信任的实验环境执行受控命令。

## M0、M1 的 TCP 出口

在开发机运行临时转发器，使用 USB 调试已授权的唯一一台 Android 设备。需要开发机 Python 3.13 和 adb，以及手机系统自带的 toybox nc。手机无需安装软件或导入 MQTT 凭据。仅适用于受控的本机测试环境，同机其他进程也能访问这两个临时回环端口。

在 `scripts/store-interconnect` 目录使用 [M1 的环境与固定实例配置](../mqtt.md) 执行。若使用独立 ADB 服务端口，先在当前终端设置 `export ANDROID_ADB_SERVER_PORT=5061` 等实际值。

```sh
adb -d get-state
adb -d shell 'ip -4 route get 223.5.5.5 | sed -n "s/.* dev \\([^ ]*\\).*/\\1/p"'
PYTHONPATH="$PWD/src" "$PY" -BP android/forward.py
```

核对手机实际接入网络、VPN 状态与路由。上面的路由检查只查询手机路由表，不能单独证明目标域名的真实出口。若 `tun0`、VPN 或合成 DNS 生效，记录为叠加网络，不计入纯移动直连样本。

转发器按 8883 和 8084 顺序输出两个随机回环端口。测试客户端只把 TCP 拨号地址替换成对应的 `127.0.0.1` 端口。TLS SNI、证书主机名验证和 WSS 的 Host 仍使用部署域名，WSS 使用原目标端口 8084、路径 `/mqtt` 和 `mqtt` 子协议。不得关闭证书检查。转发器本身不判断认证、授权或 MQTT 投递是否成功。

每个本机连接独占一条 `adb shell -T` 双向流，手机只向代码内固定的部署地址和端口发起 TCP 连接。两端均不开放局域网监听，不创建 adb 端口映射，也不写入手机文件。并发上限 8 个连接，单条空闲 90 秒关闭。测试结束按 Ctrl+C 或对本次输出的 PID 发送 SIGTERM，运行一小时也会自动退出。另行启动的专用 ADB 服务在确认没有其他使用者后通过 `adb -P 5061 kill-server` 按实际端口停止。
