#!/bin/bash
# P2-R0-M3 两种独立出口。USB 分支临时接管未配置的共享接口，有线分支仅创建 macvlan。
# 挂载、进程、DHCP、默认路由、DNS 和 nft 规则均在临时命名空间内，受测命令按调用用户运行。
set -euo pipefail
umask 077
ulimit -c 0
ipv4_only=0
if [[ ${1:-} == --ipv4-only ]]; then
    ipv4_only=1
    shift
fi
mode=usb
if [[ ${1:-} == --macvlan ]]; then
    mode=macvlan
    shift
fi
if (( EUID == 0 || $# < 2 )) || [[ ! $1 =~ ^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,14}$ || $2 != /* || ! -x $2 ]]; then
    echo '用法：以普通用户执行 android/mobile_netns.sh [--ipv4-only] [--macvlan] 接口 绝对路径命令 [参数...]' >&2
    exit 2
fi
parent=$1
shift
if [[ $mode == usb ]]; then
    if [[ ! $(readlink "/sys/class/net/$parent/device/driver") =~ /usb/drivers/(rndis_host|cdc_ncm|cdc_ether)$ ]]; then
        echo '仅接受 Android USB 网络共享接口。' >&2
        exit 2
    fi
    if [[ $(LC_ALL=C nmcli -g GENERAL.STATE device show "$parent") != '10 (unmanaged)' ||
          -n $(ip -o address show dev "$parent" scope global) ||
          -n $(ip route show dev "$parent" default) || -n $(ip -6 route show dev "$parent" default) ]]; then
        echo '请先确认 USB 网卡为 unmanaged，且宿主没有通过该接口配置地址或默认路由。' >&2
        exit 2
    fi
fi

# 外层保留原 netns FD，内层仅用它交接指定接口或创建临时子接口。
inside=$(cat <<'MOBILE'
set -euo pipefail
umask 077
parent=$1 mode=$2 uid=$3 gid=$4 home=$5 pythonpath=$6 ipv4_only=$7
shift 7
[[ $(readlink /proc/self/fd/8) != "$(readlink /proc/self/ns/net)" ]]
exec 9</proc/self/ns/net
if [[ $mode == macvlan ]]; then
    iface=plaza-m3
    # 按机器和父接口派生稳定的本地管理单播地址，避免重复启动消耗多个租约。
    application=$(printf 'plaza/m3/macvlan/v1/%s' "$parent" | sha256sum)
    token=$(systemd-id128 machine-id --app-specific="${application:0:32}")
    [[ $token =~ ^[0-9a-f]{32}$ ]]
    address="02:${token:0:2}:${token:2:2}:${token:4:2}:${token:6:2}:${token:8:2}"
    nsenter --net=/proc/self/fd/8 ip link add link "$parent" name "$iface" \
        address "$address" netns /proc/self/fd/9 type macvlan mode bridge
    trap 'ip link delete dev "$iface" 2>/dev/null || true' EXIT
else
    iface=$parent
    nsenter --net=/proc/self/fd/8 ip link set dev "$iface" netns /proc/self/fd/9
    restore_usb_interface() {
        ip link set dev "$iface" down 2>/dev/null || return 0
        ip -4 addr flush dev "$iface" scope global
        if [[ -n ${old_disable:-} ]]; then
            echo "$old_disable" > "$v6path/disable_ipv6"
            echo "$old_ra" > "$v6path/accept_ra"
        fi
        ip link set dev "$iface" netns /proc/self/fd/8
    }
    trap restore_usb_interface EXIT
fi
exec 9<&-
mount -t tmpfs -o nosuid,nodev,size=1m,mode=0755 tmpfs /run
ip link set lo up
v6path=/proc/sys/net/ipv6/conf/$iface
if [[ -e $v6path/accept_ra ]]; then
    old_disable=$(cat "$v6path/disable_ipv6")
    old_ra=$(cat "$v6path/accept_ra")
    echo "$ipv4_only" > "$v6path/disable_ipv6"
    if (( ! ipv4_only )); then
        echo 2 > "$v6path/accept_ra"
    fi
fi
ip link set dev "$iface" up

# 禁用 udhcpc 默认脚本，绝不运行宿主 DNS、路由或主机名更新钩子。
cat > /run/lease-hook <<'HOOK'
#!/bin/sh
set -eu
if [ "$1" = bound ]; then
    printf '%s\n' "$ip" "$mask" "${router%% *}" "$dns" > /run/lease
fi
HOOK
chmod 0700 /run/lease-hook
if ! busybox udhcpc -i "$iface" -n -q -f -t 4 -T 2 -s /run/lease-hook >/dev/null 2>&1 || [[ ! -s /run/lease ]]; then
    echo "独立接口未获得 IPv4 DHCP 租约。" >&2
    exit 1
fi
mapfile -t lease < /run/lease
[[ ${#lease[@]} == 4 && ${lease[1]} =~ ^[0-9]{1,2}$ ]]
[[ ${lease[0]} =~ ^[0-9.]+$ && ${lease[2]} =~ ^[0-9.]+$ ]]
ip -4 addr add "${lease[0]}/${lease[1]}" dev "$iface"
ip -4 route add default via "${lease[2]}" dev "$iface"
read -r -a dns <<< "${lease[3]}"
[[ ${#dns[@]} -ge 1 ]]
servers=
for server in "${dns[@]:0:3}"; do
    [[ $server =~ ^[0-9.]+$ ]]
    servers="${servers:+$servers, }$server"
    printf 'nameserver %s\n' "$server"
done > /run/resolv.conf
printf 'options timeout:2 attempts:2\n' >> /run/resolv.conf
chmod 0644 /run/resolv.conf
mount --bind /run/resolv.conf /etc/resolv.conf
mount -o remount,bind,ro /etc/resolv.conf
v6=false
for (( attempt=0; !ipv4_only && attempt<25; attempt++ )); do
    if [[ -n $(ip -6 route show dev "$iface" default) &&
          -n $(ip -o -6 addr show dev "$iface" scope global -tentative) ]]; then
        v6=true
        break
    fi
    sleep 0.2
done
# 除 DHCP 指定 DNS 的 53 端口外，UDP 仅允许公网高端口，拒绝本机、内网、
# 共享地址、元数据、过渡和本地同链路目标。命名空间关闭后内核自动清理本表。
{
    nft -f - <<RULES
table inet m3 {
    chain output {
        type filter hook output priority filter; policy accept;
        ip daddr { $servers } udp dport 53 accept
        udp dport 0-1023 counter drop
        meta l4proto udp fib daddr type != unicast counter drop
        meta l4proto udp ip daddr { 0.0.0.0/8, 10.0.0.0/8, 100.64.0.0/10, 127.0.0.0/8, 168.63.129.16, 169.254.0.0/16, 172.16.0.0/12, 192.0.0.0/24, 192.0.2.0/24, 192.88.99.0/24, 192.168.0.0/16, 198.18.0.0/15, 198.51.100.0/24, 203.0.113.0/24, 224.0.0.0/3 } counter drop
        meta l4proto udp ip6 daddr != 2000::/3 counter drop
        meta l4proto udp ip6 daddr { 2001::/23, 2001:db8::/32, 2002::/16, 3fff::/20 } counter drop
    }
}
RULES
    for family in 4 6; do
        key=ip
        if [[ $family == 6 ]]; then key=ip6; fi
        while read -r network; do
            [[ $network =~ ^[a-f0-9.:]+/[0-9]+$ ]]
            nft add rule inet m3 output meta l4proto udp "$key" daddr "$network" counter drop
        done < <(ip -o "-$family" addr show dev "$iface" scope global | awk '{ print $4 }')
    done
} 2>/dev/null
printf '%s 出口已隔离，IPv4 DHCP 已配置，IPv6 地址和默认路由齐备=%s，UDP 出口过滤启用。\n' "$mode" "$v6" >&2
setpriv --reuid="$uid" --regid="$gid" --clear-groups --no-new-privs \
    env -i HOME="$home" PATH=/usr/local/bin:/usr/bin:/bin PYTHONPATH="$pythonpath" \
    PYTHONDONTWRITEBYTECODE=1 LANG=C.UTF-8 TZ=Asia/Shanghai \
    timeout --kill-after=3 720 "$@" 7<&- 8<&-
MOBILE
)
exec sudo -n /bin/bash -euc '
    export PATH=/usr/sbin:/usr/bin:/sbin:/bin
    if [[ $3 == macvlan ]]; then
        [[ $(cat "/sys/class/net/$2/type") == 1 && ! -e /sys/class/net/$2/wireless ]]
        # 同一父接口不能同时复用同一派生地址；锁随外层进程自动释放。
        exec 7<"/sys/class/net/$2/ifindex"
        flock -n 7 || { echo "该父接口已有 macvlan 实验。" >&2; exit 1; }
    else
        [[ $(readlink "/sys/class/net/$2/device/driver") =~ /usb/drivers/(rndis_host|cdc_ncm|cdc_ether)$ ]]
    fi
    exec 8</proc/self/ns/net
    exec unshare --net --mount --propagation private --pid --mount-proc --fork --kill-child \
        /bin/bash -euc "$1" _ "${@:2}"
' _ "$inside" "$parent" "$mode" "$(id -u)" "$(id -g)" "$HOME" "${PYTHONPATH:-}" "$ipv4_only" "$@"
