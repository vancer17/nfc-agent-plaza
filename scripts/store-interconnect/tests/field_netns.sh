#!/bin/bash
# 两个独立网络命名空间经一对 veth 测试手工 SDP 交换入口。全程无宿主机接口、
# 转发或默认路由。使用通过公网单播过滤的 IPv6 地址，仅在这条隔离链路有效。
set -euo pipefail
umask 077
ulimit -c 0
python=${PYTHON:-$(command -v python3)}
if (( EUID == 0 )) || [[ $python != /* || ! -x $python ]]; then exit 2; fi
cd -- "$(dirname -- "$0")/.."
home=$(mktemp -d /tmp/store-field.XXXXXXXX)
trap 'rm -rf -- "$home"' EXIT
mkdir "$home/offer" "$home/answer"
# 以下两个脚本均在降权后运行。两个进程发布就绪事件后才允许复制 SDP。
start_peer='
    set -o pipefail
    "$1" -B -m interconnect field "$2" "$HOME/$2" | tee "$HOME/$2.events"
'
exchange_files='
    for role in offer answer; do
        target=offer
        if [[ $role == offer ]]; then target=answer; fi
        for attempt in {1..200}; do
            if grep -qs field_publish "$HOME/$role.events" &&
               grep -qs field_ready "$HOME/$target.events"; then break; fi
            sleep 0.05
        done
        grep -qs field_ready "$HOME/$target.events"
        cp -- "$HOME/$role/$role.sdp" "$HOME/$target/.incoming"
        mv -- "$HOME/$target/.incoming" "$HOME/$target/$role.sdp"
    done
'
sudo -n /usr/bin/unshare --net --mount --pid --mount-proc --fork --kill-child /bin/bash -euc '
    /usr/bin/unshare --net /bin/sleep 60 &
    second=$!
    for attempt in {1..100}; do
        if [[ $(readlink "/proc/$second/ns/net") != "$(readlink /proc/self/ns/net)" ]]; then break; fi
        sleep 0.02
    done
    test "$(readlink "/proc/$second/ns/net")" != "$(readlink /proc/self/ns/net)"
    other=(/usr/bin/nsenter -t "$second" --net)
    ip link add edge1 type veth peer name edge2 netns "$second"
    ip link set lo up
    ip link set edge1 up
    ip -6 address add 2001:db9:ac::1/64 dev edge1 nodad
    "${other[@]}" ip link set lo up
    "${other[@]}" ip link set edge2 up
    "${other[@]}" ip -6 address add 2001:db9:ac::2/64 dev edge2 nodad
    for version in -4 -6; do
        test -z "$(ip "$version" route show default)"
        test -z "$("${other[@]}" ip "$version" route show default)"
    done
    home=$3
    python=$4
    drop=(/usr/bin/setpriv --reuid="$1" --regid="$2" --clear-groups --no-new-privs
          /usr/bin/env -i HOME="$home" TMPDIR="$home" LANG=C.UTF-8 PATH=/usr/bin:/bin PYTHONPATH="$PWD/src")
    run=(/usr/bin/timeout --kill-after=2 30 /bin/bash -euc "$5" _ "$python")
    "${other[@]}" "${drop[@]}" "${run[@]}" answer &
    responder=$!
    "${drop[@]}" "${run[@]}" offer &
    caller=$!
    "${drop[@]}" /bin/bash -euc "$6"
    wait "$caller"
    wait "$responder"
' _ "$(id -u)" "$(id -g)" "$home" "$python" "$start_peer" "$exchange_files"
