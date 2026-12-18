#!/bin/bash
# M5 双端恢复试验。固定向本机测试 Broker 透传 TLS，两端只通过隔离的 IPv6 veth 直连。
set -euo pipefail
umask 077
ulimit -c 0

usage() {
    echo "用法: $0 --scenario restart|renumber|oneway|window|mixed|delayed [--faults 1..10] [--recover-limit 秒] --ca CA --issuer PUB --status BIN A B" >&2
    exit 2
}

python=${PYTHON:-$(command -v python3)}
if (( EUID == 0 )) || [[ $python != /* || ! -x $python ]]; then usage; fi
base=$(cd -- "$(dirname -- "$0")/.." && pwd)
export PYTHONPATH="$base/src"
scenario= faults= limit=165 ca= issuer= status=
while [[ ${1:-} == -* ]]; do
    (( $# >= 2 )) || usage
    case "$1" in
        --scenario) scenario=$2 ;;
        --faults) faults=$2 ;;
        --recover-limit) limit=$2 ;;
        --ca) ca=$2 ;;
        --issuer) issuer=$2 ;;
        --status) status=$2 ;;
        *) usage ;;
    esac
    shift 2
done
if [[ $# != 2 || ! -f $ca || ! -f $issuer || ! -f $status || ! -d $1 || ! -d $2 ||
      ! $limit =~ ^([1-9][0-9]?|[1-8][0-9][0-9]|900)$ ]]; then usage; fi
case "$scenario" in
    restart|renumber|oneway)
        faults=${faults:-1}
        [[ $faults =~ ^([1-9]|10)$ ]] || usage ;;
    window|mixed|delayed)
        [[ ${faults:-0} == 0 ]] || usage
        faults=0 ;;
    *) usage ;;
esac

home=$(mktemp -d /tmp/plaza-m5.XXXXXXXX)
proxies=()
runner=
cleanup() {
    local pid
    for pid in "$runner" "${proxies[@]}"; do
        if [[ -n $pid ]]; then
            kill "$pid" 2>/dev/null || true
            wait "$pid" 2>/dev/null || true
        fi
    done
    find "$home" -depth -delete
}
trap cleanup EXIT
trap 'exit 130' INT TERM

common=(--local --issuer "$issuer" --status "$status")
"$python" -BP -m plaza_mqtt direct prepare "${common[@]}" "$1" "$2" "$home/trial"
touch "$home"/{A,B,faults}.jsonl
proxy=/usr/lib/systemd/systemd-socket-proxyd
test -x "$proxy"
# 宿主只有临时私有目录中的 Unix 套接字，两个 TCP 目的地均固定为回环地址。
for side in A B; do
    port=28883
    if [[ $side == B ]]; then port=28084; fi
    /usr/bin/systemd-socket-activate -l "$home/$side.sock" "$proxy" -c 4 "127.0.0.1:$port" 2>/dev/null &
    proxies+=("$!")
    for attempt in {1..100}; do
        if [[ -S $home/$side.sock ]]; then break; fi
        sleep 0.02
    done
    test -S "$home/$side.sock"
done

# 临时 PID 命名空间中的 PID 1 只负责网络与进程调度。所有用户代码、日志写入、
# 试验身份处理及转接均先降权。PID 1 退出时回收隔离网络内所有残留进程。
isolate=$(cat <<'ISOLATE'
set -euo pipefail
uid=$1 gid=$2 host_net=$3 source=$4 home=$5 scenario=$6 faults=$7 limit=$8
shift 8
python=$1 proxy=$2 a=$3 b=$4
shift 4
first=$(readlink /proc/self/ns/net)
test "$first" != "$host_net"
/usr/bin/unshare --net /bin/sleep "$((limit + 25))" &
second=$!
for attempt in {1..100}; do
    if [[ $(readlink "/proc/$second/ns/net") != "$first" ]]; then break; fi
    sleep 0.02
done
other=(/usr/bin/nsenter --no-fork -t "$second" --net)
peer=$("${other[@]}" readlink /proc/self/ns/net)
test "$peer" != "$first" && test "$peer" != "$host_net" || exit 2
drop=(/usr/bin/setpriv --reuid="$uid" --regid="$gid" --clear-groups --no-new-privs
      /usr/bin/env -i HOME="$home" TMPDIR="$home" LANG=C.UTF-8 PATH=/usr/bin:/bin PYTHONPATH="$source")
ip link add edge1 type veth peer name edge2 netns "$second"
for number in 1 2; do
    ns=() side=A port=28883
    if (( number == 2 )); then ns=("${other[@]}"); side=B; port=28084; fi
    "${ns[@]}" ip link set lo up
    "${ns[@]}" ip link set "edge$number" addrgenmode none
    "${ns[@]}" ip link set "edge$number" up
    "${ns[@]}" ip -6 address add "2001:db9:ac::$number/64" dev "edge$number" nodad
    for version in -4 -6; do
        test -z "$("${ns[@]}" ip "$version" route show default)"
    done
    "${ns[@]}" "${drop[@]}" /usr/bin/systemd-socket-activate -l "127.0.0.1:$port" \
        "$proxy" -c 4 "$home/$side.sock" 2>/dev/null &
    listener=$!
    for attempt in {1..100}; do
        if [[ -n $("${ns[@]}" ss -H -ltn "sport = :$port") ]]; then break; fi
        sleep 0.02
    done
    kill -0 "$listener"
    test -n "$("${ns[@]}" ss -H -ltn "sport = :$port")"
done

# 重启仅替换两个端点的进程，沿用原始 M2 关系及已完成轮次标记。
run=("$python" -BPu -m plaza_mqtt direct run "$@" --trial "$home/trial"
     --recover --probe-dir "$home" --rounds "$((faults + 1))" --recover-limit "$limit")
ages_a=() ages_b=()
if [[ $scenario == window ]]; then ages_a=(--outage-age 60); ages_b=(--outage-age 90); fi
if [[ $scenario == mixed ]]; then ages_a=(--outage-age 360); ages_b=(--outage-age 1900); fi
launch() {
    local endpoint='exec "$@" >>"$HOME/$0.jsonl"'
    "${other[@]}" "${drop[@]}" /bin/bash -euc "$endpoint" \
        B "${run[@]}" "${ages_b[@]}" --side B --via 28084 "$b" &
    receiver=$!
    if [[ $scenario == delayed ]]; then sleep 12; fi
    "${drop[@]}" /bin/bash -euc "$endpoint" \
        A "${run[@]}" "${ages_a[@]}" --side A --via 28883 "$a" &
    sender=$!
}
stamp() {
    "${drop[@]}" /usr/bin/python3 -IB -c '
import json, sys, time
from datetime import datetime, timedelta, timezone
row = dict(time=datetime.now(timezone(timedelta(hours=8))).isoformat(timespec="milliseconds"),
           monotonic_ms=time.monotonic_ns()//1000000, scenario=sys.argv[2],
           index=int(sys.argv[3]), event=sys.argv[4])
if sys.argv[5]:
    row["dropped_packets"] = int(sys.argv[5])
with open(sys.argv[1], "a") as stream:
    print(json.dumps(row), file=stream)
' "$home/faults.jsonl" "$scenario" "$index" "$1" "${2:-}"
}
check_workers() {
    kill -0 "$sender"
    kill -0 "$receiver"
    sleep 0.05
}
expect_killed() {
    local status=0
    wait "$1" 2>/dev/null || status=$?
    (( status == 137 ))
}
launch
for ((index=1; index<=faults; index++)); do
    while [[ ! -f $home/A.$index.ready || ! -f $home/B.$index.ready ]]; do check_workers; done
    case "$scenario" in
        restart)
            stamp fault_injected
            kill -KILL "$sender" "$receiver"
            expect_killed "$sender"
            expect_killed "$receiver"
            stamp fault_cleared
            launch ;;
        renumber)
            stamp fault_injected
            for number in 1 2; do
                ns=()
                if (( number == 2 )); then ns=("${other[@]}"); fi
                old=$(((index - 1) * 2 + number))
                new=$((index * 2 + number))
                "${ns[@]}" ip -6 address add "2001:db9:ac::$new/64" dev "edge$number" nodad
                "${ns[@]}" ip -6 address del "2001:db9:ac::$old/64" dev "edge$number"
            done
            stamp fault_cleared ;;
        oneway)
            # 仅拦截 A → B 的 UDP，B → A 与信令 TCP 不受影响。一直等到自主判失联。
            "${other[@]}" nft add table inet m5
            "${other[@]}" nft 'add chain inet m5 input { type filter hook input priority filter; policy accept; }'
            stamp fault_injected
            "${other[@]}" nft add rule inet m5 input iifname edge2 meta l4proto udp counter drop
            while [[ ! -f $home/A.$index.lost && ! -f $home/B.$index.lost ]]; do check_workers; done
            rule=$("${other[@]}" nft list chain inet m5 input)
            [[ $rule =~ counter[[:space:]]packets[[:space:]]([1-9][0-9]*) ]] || exit 1
            dropped=${BASH_REMATCH[1]}
            "${other[@]}" nft delete table inet m5
            stamp fault_cleared "$dropped" ;;
    esac
done

# 一端提前失败时立刻终止另一端；最后的成功回执允许对端稍迟完成关闭。
wait -n -p finished "$sender" "$receiver"
remaining=$sender
if [[ $finished == "$sender" ]]; then remaining=$receiver; fi
for attempt in {1..150}; do
    if ! kill -0 "$remaining" 2>/dev/null; then break; fi
    sleep 0.05
done
if kill -0 "$remaining" 2>/dev/null; then exit 1; fi
wait "$remaining"
ISOLATE
)

# 硬超时覆盖端点重启、网络切换、故障等待及最终退出，不能由进程重启重置。
sudo -n /usr/bin/timeout --kill-after=3 "$((limit + 15))" \
    /usr/bin/unshare --net --mount --pid --mount-proc --fork --kill-child \
    /bin/bash -euc "$isolate" _ "$(id -u)" "$(id -g)" "$(readlink /proc/self/ns/net)" \
    "$PYTHONPATH" "$home" "$scenario" "$faults" "$limit" "$python" "$proxy" "$1" "$2" \
    "${common[@]}" --ca "$ca" &
runner=$!
result=0
wait "$runner" || result=$?
runner=
"$python" -IB "$base/tests/m5_report.py" "$home" "$scenario" "$faults" || result=1
exit "$result"
