#!/bin/bash
# P2-R0-M3/M4 单轮和多轮验证。两个无默认路由的网络命名空间只通过 veth 互连。
# MQTT 模式的固定出口只透传 TCP，TLS 和 MQTT 鉴权仍由被测端点完成。
set -euo pipefail
umask 077
ulimit -c 0
python=${PYTHON:-$(command -v python3)}
if (( EUID == 0 )) || [[ $python != /* || ! -x $python ]]; then exit 2; fi
base=$(cd -- "$(dirname -- "$0")/.." && pwd)
export PYTHONPATH="$base/src"
manual=0 blocked=0 cloud=0 count=1
control=0 revoke=0 views=0 cut=0 broker_lab=
options=()
ca= issuer= status=
while (( $# )); do
    case "$1" in
        --manual) manual=1 ;;
        --block-udp) blocked=1 ;;
        --cloud) cloud=1 ;;
        --control) control=$2; shift; [[ $control =~ ^([1-9][0-9]?|100)$ ]] || exit 2 ;;
        --hold) [[ $2 =~ ^([0-9]|[1-8][0-9]|90)$ ]] || exit 2; options+=("$1" "$2"); shift ;;
        --on-demand) (( !views )) || exit 2; views=1 ;;
        --views)
            (( !views )) && [[ ${2:-} =~ ^([1-9]|[12][0-9]|30)$ ]] || exit 2
            views=$2; shift ;;
        --revoke-test) revoke=1; options+=("$1") ;;
        --cut-signal) cut=1 ;;
        --broker-lab) broker_lab=$2; shift; [[ $broker_lab == /* && -f $broker_lab && -x $broker_lab ]] || exit 2 ;;
        --count) count=$2; shift ;;
        --ca) ca=$2; shift ;;
        --issuer) issuer=$2; shift ;;
        --status) status=$2; shift ;;
        -*) exit 2 ;;
        *) break ;;
    esac
    shift
done
if [[ $# != 2 || ! -f $ca || ! -f $issuer || ! -f $status ||
      ! -d $1 || ! -d $2 || ! $count =~ ^([1-9][0-9]?|100)$ ]] ||
   (( !control && (${#options[@]} || cut) || views > control || revoke && count != 1 || cut && (manual || blocked) )) ||
   [[ -n $broker_lab && ( $cut != 1 || $cloud != 0 || $count != 1 ) ]]; then
    echo "用法: $0 [--cloud] [--manual] [--block-udp] [--count 1..100] [--control 1..100 [--hold 0..90] [--on-demand | --views 1..30] [--revoke-test] [--cut-signal [--broker-lab LAB]]] --ca CA --issuer PUB --status BIN A B" >&2
    exit 2
fi
limit=65
if (( control )); then
    options+=(--control "$control")
    if (( views )); then options+=(--views "$views"); fi
    limit=540
fi

home=$(mktemp -d /tmp/plaza-m3.XXXXXXXX)
proxies=()
runner=
stop_proxies() {
    for pid in "${proxies[@]}"; do
        kill "$pid" 2>/dev/null || true
        wait "$pid" 2>/dev/null || true
    done
    proxies=()
}
cleanup() {
    if [[ -n $runner ]]; then
        kill "$runner" 2>/dev/null || true
        wait "$runner" 2>/dev/null || true
    fi
    stop_proxies
    find "$home" -depth -delete
}
trap cleanup EXIT
trap 'exit 130' INT TERM
common=(--issuer "$issuer" --status "$status")
if (( !cloud )); then common+=(--local); fi
"$python" -BP -m plaza_mqtt direct prepare "${common[@]}" "$1" "$2" "$home/trial"

# 复用系统的套接字激活和双向转接，宿主机不创建任何 TCP 监听端口。
# 仅允许受控的固定出口，严禁将设备输入作为代理目标或记录转接内容。
proxy=/usr/lib/systemd/systemd-socket-proxyd
start_proxies() {
    local round=$1 side target attempt
    test -x "$proxy"
    for side in A B; do
        if (( cloud )); then
            target=$("$python" -BP -c '
from pathlib import Path
import socket
import sys
from plaza_mqtt import Route
route = Route(Path(sys.argv[1]), wss=sys.argv[2] == "B")
# 仅信令 TCP 出口使用宿主系统的 IPv4 解析。代理程序不会在双栈首选失败后自动重试。
address = socket.getaddrinfo(route.host, route.port, socket.AF_INET, socket.SOCK_STREAM)[0][4][0]
print(f"{address}:{route.port}")
' "$ca" "$side")
        elif [[ $side == A ]]; then
            target=127.0.0.1:28883
        else
            target=127.0.0.1:28084
        fi
        /usr/bin/systemd-socket-activate -l "$round/$side.sock" "$proxy" -c 1 "$target" 2>/dev/null &
        proxies+=("$!")
        for attempt in {1..100}; do
            if [[ -S $round/$side.sock ]]; then break; fi
            sleep 0.02
        done
        test -S "$round/$side.sock"
    done
}

# 故障注入只在宿主普通用户进程执行。释放标记出现前、代理切断验证失败时均不允许开始查询。
cut_signal() {
    local round=$1 attempt pid listeners
    for attempt in {1..1200}; do
        if [[ -f $round/barrier/A.released && -f $round/barrier/B.released ]]; then break; fi
        [[ -e /proc/$runner ]] || return 1
        sleep 0.05
    done
    [[ -f $round/barrier/A.released && -f $round/barrier/B.released ]] || return 1
    for pid in "${proxies[@]}"; do kill -0 "$pid" || return 1; done
    stop_proxies
    if [[ -n $broker_lab ]]; then
        "$broker_lab" stop >/dev/null || return 1
        for attempt in {1..100}; do
            listeners=$(ss -H -ltn 'sport = :28883 or sport = :28084') || return 1
            if [[ -z $listeners ]]; then break; fi
            sleep 0.05
        done
        [[ -z $listeners ]] || return 1
    fi
    "$python" -IB - "$round" "$([[ -n $broker_lab ]] && echo 1 || echo 0)" "$iteration" <<'PY' || return 1
import errno, json, socket, sys
from datetime import datetime, timedelta, timezone
for side in "AB":
    with socket.socket(socket.AF_UNIX) as probe:
        if probe.connect_ex(sys.argv[1] + "/" + side + ".sock") not in (errno.ECONNREFUSED, errno.ENOENT):
            sys.exit(1)
print(json.dumps(dict(time=datetime.now(timezone(timedelta(hours=8))).isoformat(timespec="milliseconds"),
                      event="control_signal_cut", round=int(sys.argv[3]),
                      proxy_closed=True, broker_stopped=sys.argv[2]=="1")))
PY
    touch "$round/barrier/continue"
}

# 下方端点脚本始终在 setpriv 降权后运行。每一轮重建进程、UDP 套接字和隔离网络。
endpoint='
    side=$1 device=$2 home=$3 blocked=$4 manual=$5 python=$6 proxy=$7
    shift 7
    root=${home%/*}
    if (( manual )); then
        set -- "$@" --manual "$home/exchange"
    else
        port=28883
        if [[ $side == B ]]; then port=28084; fi
        /usr/bin/systemd-socket-activate -l "127.0.0.1:$port" "$proxy" -c 1 "$home/$side.sock" 2>/dev/null &
        pid=$!
        for attempt in {1..100}; do
            if [[ -n $(ss -H -ltn "sport = :$port") ]]; then break; fi
            sleep 0.02
        done
        kill -0 "$pid"
        set -- "$@" --via "$port"
    fi
    result=0
    "$python" -BP -m plaza_mqtt direct run "$@" --side "$side" --trial "$root/trial" "$device" \
        >"$home/$side.jsonl" || result=$?
    if (( !blocked )); then exit "$result"; fi
    # 只有受阻端点明确报告 ICE 失败方可通过。启动、授权、投递等错误不能充当负例。
    test "$result" = 1
    test -s "$home/$side.jsonl"
    "$python" -IB -c "
import json, sys
with open(sys.argv[1]) as stream:
    result = json.loads(stream.readlines()[-1])
sys.exit(not (result.get(\"event\") == \"direct_failed\" and result.get(\"stage\") == \"ice\"))
" "$home/$side.jsonl"
'

# 所有网络与过滤命令均在 unshare 创建的独立命名空间内执行。PID 1 退出时，
# 该轮全部端点和回环转接一起收回。仅将公开测试地址赋给两条隔离接口。
isolate='
    limit=$1
    shift
    uid=$1 gid=$2 host_net=$3 source=$4 endpoint=$5 a=$6 b=$7 home=$8 blocked=$9
    shift 7
    first=$(readlink /proc/self/ns/net)
    test "$first" != "$host_net"
    /usr/bin/unshare --net /bin/sleep "$((limit + 25))" &
    second=$!
    for attempt in {1..100}; do
        if [[ $(readlink "/proc/$second/ns/net") != "$first" ]]; then break; fi
        sleep 0.02
    done
    other=(/usr/bin/nsenter -t "$second" --net)
    peer=$("${other[@]}" readlink /proc/self/ns/net)
    test "$peer" != "$first" && test "$peer" != "$host_net" || exit 2
    ip link add edge1 type veth peer name edge2 netns "$second"
    for index in 1 2; do
        ns=()
        if (( index == 2 )); then ns=("${other[@]}"); fi
        "${ns[@]}" ip link set lo up
        "${ns[@]}" ip link set "edge$index" up
        "${ns[@]}" ip -6 address add "2001:db9:ac::$index/64" dev "edge$index" nodad
        for version in -4 -6; do
            test -z "$("${ns[@]}" ip "$version" route show default)"
        done
        if (( blocked )); then
            "${ns[@]}" nft add table inet m3
            "${ns[@]}" nft "add chain inet m3 input { type filter hook input priority filter; policy accept; }"
            "${ns[@]}" nft add rule inet m3 input meta l4proto udp counter drop
        fi
    done
    run=(/usr/bin/setpriv --reuid="$uid" --regid="$gid" --clear-groups --no-new-privs
         /usr/bin/env -i HOME="$home" TMPDIR="$home" LANG=C.UTF-8 PATH=/usr/bin:/bin PYTHONPATH="$source"
         /usr/bin/timeout --kill-after=2 "$limit" /bin/bash -euc "$endpoint" _)
    "${other[@]}" "${run[@]}" B "$b" "$@" &
    receiver=$!
    "${run[@]}" A "$a" "$@" &
    sender=$!
    result=0
    wait "$sender" || result=1
    wait "$receiver" || result=1
    if (( blocked )); then
        # 同时证明 nft 确实丢弃过 UDP，避免把未发包的本地错误误报成阻断成功。
        { nft list chain inet m3 input; "${other[@]}" nft list chain inet m3 input; } |
            grep -Eq "counter packets [1-9][0-9]* "
    fi
    exit "$result"
'
for ((iteration=1; iteration<=count; iteration++)); do
    round="$home/$iteration"
    mkdir "$round"
    if (( manual )); then mkdir "$round/exchange"; else start_proxies "$round"; fi
    barrier=()
    if (( cut )); then mkdir "$round/barrier"; barrier=(--barrier "$round/barrier"); fi
    result=0
    sudo -n /usr/bin/unshare --net --mount --pid --mount-proc --fork --kill-child \
        /bin/bash -euc "$isolate" _ "$limit" "$(id -u)" "$(id -g)" "$(readlink /proc/self/ns/net)" \
        "$PYTHONPATH" "$endpoint" "$1" "$2" "$round" "$blocked" "$manual" "$python" "$proxy" \
        "${common[@]}" --ca "$ca" "${options[@]}" "${barrier[@]}" &
    runner=$!
    if (( cut )); then cut_signal "$round" || result=1; fi
    wait "$runner" || result=$?
    runner=
    stop_proxies
    if (( control && !blocked )); then
        "$python" -IB "$base/tests/m4_report.py" "$round" "$iteration" "$control" "$revoke" "$views" || result=1
    else
        for side in A B; do
            test -s "$round/$side.jsonl"
            cat "$round/$side.jsonl"
        done
    fi
    if (( result )); then exit "$result"; fi
done
