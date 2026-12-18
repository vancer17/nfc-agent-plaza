#!/bin/bash
# 经营诊断的可选 CS2 握手放行，仅由系统管理员维护，不读取边缘服务账号的私有授权。
set -euo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
umask 077
action=${1:?需要 start 或 stop}
state=/run/nfc-camera-cs2-ufw
evidence=/run/nfc-camera-cs2-evidence
set_name=nfc_edge_cs2
[[ "$EUID" = 0 && "$#" = 1 && ( "$action" = start || "$action" = stop ) ]]
[[ -d "$state" && ! -L "$state" && "$(stat -c '%u:%a' "$state")" = 0:700 ]]
exec 9>"$state/lock"
flock -x 9

# 停用时使用启动时的地址与端口范围，配置变动后仍能精确清理原规则。
if [[ "$action" = start ]]; then
    config=/etc/nfc-camera-cs2.conf
    [[ ! -e "$state/active" && -f "$config" && ! -L "$config" && "$(stat -c '%u:%a' "$config")" = 0:600 ]]
    cat /proc/sys/net/ipv4/ip_local_port_range "$config" > "$state/pending"
    snapshot="$state/pending"
else
    snapshot="$state/active"
    [[ -e "$snapshot" ]] || exit 0
fi

# 仅接受单个规范私网 IPv4 地址，拒绝网段、地址列表、通配符和主机名。
private_ipv4() {
    local ip=$1 octet
    [[ "$ip" =~ ^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.) ]]
    [[ "$ip" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]]
    for octet in ${ip//./ }; do
        [[ "$octet" = 0 || "$octet" != 0* ]] && ((octet < 256)) || return 1
    done
}

# 配置第一行为接口名、本机地址和服务 UID，随后每行一台直接邻接的相机地址及 MAC。
ips=()
macs=()
{
    read -r low high
    read -r dev local_ip edge_uid extra
    [[ -z "$extra" && "$dev" =~ ^[A-Za-z0-9][A-Za-z0-9_.-]{0,14}$ && "$edge_uid" =~ ^[1-9][0-9]*$ ]]
    private_ipv4 "$local_ip"
    while read -r address mac trailing || [[ -n "$address" ]]; do
        private_ipv4 "$address"
        [[ "$local_ip" != "$address" && -z "$trailing" && "$mac" =~ ^([[:xdigit:]]{2}:){5}[[:xdigit:]]{2}$ ]]
        # 规则只匹配直接邻接的单播设备。一个地址或 MAC 对应多台相机时无法安全换址。
        mac=${mac,,}
        if [[ "$action" = start ]]; then
            [[ "$mac" != 00:00:00:00:00:00 && "${mac:1:1}" =~ [02468ace] ]]
            [[ " ${ips[*]} " != *" $address "* && " ${macs[*]} " != *" $mac "* ]]
        fi
        ips+=("$address")
        macs+=("$mac")
    done
} < "$snapshot"
(( ${#ips[@]} >= 1 && ${#ips[@]} <= 64 ))

# 仅添加或删除本组件的精确规则，不刷新 UFW，不改变其他链的策略。
rule() {
    if [[ "$action" = start ]]; then
        iptables -w 5 -A "$@"
    elif iptables -w 5 -C "$@" 2>/dev/null; then
        iptables -w 5 -D "$@"
    fi
}

# 实测 CS2 请求和回包的 IPv4 总长分别为 32、52 字节。只跟踪本机主动发起的首包。
configure_rules() {
    local i
    for i in "${!ips[@]}"; do
        rule ufw-after-output -o "$dev" -s "$local_ip" -d "${ips[$i]}" -p udp \
            --sport "$low:$high" --dport 32108 -m owner --uid-owner "$edge_uid" \
            -m length --length 32 -m comment --comment nfc-edge-cs2 \
            -j SET --add-set "$set_name" dst,src --exist --timeout 6
        rule ufw-after-input -i "$dev" -d "$local_ip" -s "${ips[$i]}" -p udp \
            --dport "$low:$high" -m mac --mac-source "${macs[$i]}" \
            -m conntrack --ctstate NEW -m set --match-set "$set_name" src,dst \
            -m length --length 52 -m comment --comment nfc-edge-cs2 -j ACCEPT
    done
}

# 权限摘要与原始配置分开，目录仅允许采集 UID 按已知 MAC 查找，禁止列出其它设备。
publish_evidence() {
    local i file
    command -v setfacl >/dev/null && command -v getfacl >/dev/null || return 1
    [[ -d "$evidence" && ! -L "$evidence" && "$(stat -c '%u:%a' "$evidence")" = 0:700 ]] || return 1
    setfacl -b "$evidence" || return 1
    for i in "${!ips[@]}"; do
        file="$evidence/${macs[$i]}"
        printf '%s %s\n%s %s %s\n%s %s\n' "$low" "$high" "$dev" "$local_ip" "$edge_uid" \
            "${ips[$i]}" "${macs[$i]}" > "$file" || return 1
        setfacl -m "u:$edge_uid:r--" "$file" || return 1
    done
    # 启动过程中如有编辑，拒绝发布旧快照。原始文件继续由 root 独占。
    tail -n +2 "$state/active" | cmp -s "$config" - || return 1
    setfacl -m "u:$edge_uid:--x" "$evidence" || return 1
}

# 停用前撤销目录访问，systemd 在单元退出后回收该目录。
withdraw_evidence() {
    if [[ -d "$evidence" && ! -L "$evidence" ]]; then
        chmod 0700 "$evidence"
        local mac
        for mac in "${macs[@]}"; do
            rm -f -- "$evidence/$mac"
        done
    fi
}

# 独占集合创建成功后才允许回滚，安装中断不能删去其他配置。
cleanup() {
    action=stop
    configure_rules
    ipset destroy "$set_name"
    rm -f "$state/active"
}
if [[ "$action" = start ]]; then
    ipset create "$set_name" hash:ip,port family inet timeout 6 maxelem 256
    trap cleanup EXIT
    configure_rules
    mv "$snapshot" "$state/active"
    trap - EXIT
    if ! publish_evidence; then
        withdraw_evidence
        echo "CS2 已应用，但只读核验不可用，请检查 acl、系统单元和配置" >&2
    fi
else
    withdraw_evidence
    cleanup
fi
