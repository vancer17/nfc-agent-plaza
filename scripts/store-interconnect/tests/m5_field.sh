#!/bin/bash
# P2-R0-M5 办公网和移动网双端进程重启。只复用网络空间和试验账本。
# 同步文件只供故障注入，不在两个端点间传递密钥、协商描述或业务数据。
set -euo pipefail
umask 077
ulimit -c 0
python=${PYTHON:-$(command -v python3)}
if (( EUID == 0 )) || [[ $python != /* || ! -x $python ]]; then exit 2; fi
base=$(cd -- "$(dirname -- "$0")/.." && pwd)
export PYTHONPATH="$base/src"
lan= usb= ca= issuer= status= faults=1
while (( $# )); do
    case "$1" in
        --lan) lan=${2:-} ;;
        --usb) usb=${2:-} ;;
        --ca) ca=${2:-} ;;
        --issuer) issuer=${2:-} ;;
        --status) status=${2:-} ;;
        --faults) faults=${2:-} ;;
        -*) exit 2 ;;
        *) break ;;
    esac
    (( $# >= 2 )) || exit 2
    shift 2
done
if [[ $# != 2 || ! -f $ca || ! -f $issuer || ! -f $status || ! -d $1 || ! -d $2 ||
      -z $lan || -z $usb || $lan == "$usb" || ! $faults =~ ^([1-9]|10)$ ]]; then
    echo "用法: $0 --lan IFACE --usb IFACE --ca CA --issuer PUB --status BIN [--faults 1..10] A B" >&2
    exit 2
fi

home=$(mktemp -d /tmp/plaza-m5-field.XXXXXXXX)
jobs=()
stop_endpoints() {
    # 先让降权端点回收 CLI，给外层 mobile_netns.sh 留出归还 USB 接口的时间。
    touch "$home/stopped"
    for attempt in {1..100}; do
        if ! kill -0 "${jobs[@]}" 2>/dev/null; then break; fi
        sleep 0.05
    done
    for pid in "${jobs[@]}"; do
        kill "$pid" 2>/dev/null || true
        wait "$pid" 2>/dev/null || true
    done
    jobs=()
}
cleanup() {
    if (( ${#jobs[@]} )); then stop_endpoints; fi
    find "$home" -depth -delete
}
trap cleanup EXIT
trap 'exit 130' INT TERM
common=(--issuer "$issuer" --status "$status")
"$python" -BP -m plaza_mqtt direct prepare "${common[@]}" "$1" "$2" "$home/trial" >/dev/null

# 此脚本在两侧独立 PID 空间降权后执行。只给自己启动的 CLI 发信号，不读取外部 PID。
endpoint=$(cat <<'ENDPOINT'
set -euo pipefail
side=$1 device=$2 home=$3 rounds=$4 python=$5
shift 5
child=
cleanup_child() {
    if [[ -n $child ]]; then
        kill -KILL "$child" 2>/dev/null || true
        wait "$child" 2>/dev/null || true
    fi
}
trap cleanup_child EXIT
trap 'exit 130' INT TERM
await_marker() {
    while [[ ! -e $home/$1 ]]; do
        [[ ! -e $home/stopped ]] || exit 1
        if [[ -n $child ]]; then kill -0 "$child" 2>/dev/null || exit 1; fi
        sleep 0.025
    done
    [[ ! -e $home/stopped ]]
}
touch "$home/$side.online"
await_marker start
for ((i=1; i<=rounds; i++)); do
    "$python" -uBP -m plaza_mqtt direct run "$@" --recover --rounds "$rounds" \
        --recover-limit 165 --probe-dir "$home" --trial "$home/trial" --side "$side" "$device" \
        >>"$home/$side.jsonl" &
    child=$!
    if (( i == rounds )); then
        while kill -0 "$child" 2>/dev/null; do
            [[ ! -e $home/stopped ]] || exit 1
            sleep 0.05
        done
        wait "$child"
        child=
        test -f "$home/$side.$i.ready"
        touch "$home/$side.done"
        break
    fi
    await_marker "kill.$i"
    kill -KILL "$child"
    code=0
    wait "$child" 2>/dev/null || code=$?
    child=
    [[ $code == 137 ]]
    touch "$home/$side.$i.killed"
    await_marker "resume.$i"
done
ENDPOINT
)
run=("$home" "$((faults + 1))" "$python" "${common[@]}" --ca "$ca")
wrapper="$base/android/mobile_netns.sh"
"$wrapper" --macvlan "$lan" /bin/bash -c "$endpoint" _ A "$1" "${run[@]}" >/dev/null &
jobs+=("$!")
"$wrapper" "$usb" /bin/bash -c "$endpoint" _ B "$2" "${run[@]}" >/dev/null &
jobs+=("$!")

await_pair() {
    local marker=$1 limit=$((SECONDS + $2)) side index
    until [[ -f $home/A.$marker && -f $home/B.$marker ]]; do
        (( SECONDS < limit )) || return 1
        for index in 0 1; do
            side=A
            if (( index )); then side=B; fi
            [[ -f $home/$side.$marker ]] || kill -0 "${jobs[$index]}" 2>/dev/null || return 1
        done
        sleep 0.05
    done
}
stamp() {
    "$python" -IB - "$1" "$2" >>"$home/faults.jsonl" <<'PY'
import json, sys, time
from datetime import datetime, timedelta, timezone

print(json.dumps(dict(time=datetime.now(timezone(timedelta(hours=8))).isoformat(timespec="milliseconds"),
                      monotonic_ms=time.monotonic_ns() // 1_000_000, scenario="restart",
                      event=sys.argv[1], index=int(sys.argv[2]))))
PY
}
inject_restarts() {
    local i
    await_pair online 40 || return 1
    touch "$home/start" || return 1
    for ((i=1; i<=faults; i++)); do
        await_pair "$i.ready" 180 || return 1
        stamp fault_injected "$i" || return 1
        touch "$home/kill.$i" || return 1
        await_pair "$i.killed" 5 || return 1
        stamp fault_cleared "$i" || return 1
        touch "$home/resume.$i" || return 1
    done
    await_pair done 180
}
result=0
if inject_restarts; then
    for pid in "${jobs[@]}"; do wait "$pid" || result=1; done
    jobs=()
else
    result=1
    stop_endpoints
fi
"$python" -IB "$base/tests/m5_report.py" "$home" restart "$faults" || result=1
exit "$result"
