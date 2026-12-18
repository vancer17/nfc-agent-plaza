#!/bin/bash
# P2-R0-M3/M4 真实双线路实验。两个独立网络空间各启动一次，轮次之间只复用已验证的
# 试验配对和网络环境。每轮重新启动端点进程、生成 ICE 凭据，密封文件不会跨轮复用。
set -euo pipefail
umask 077
ulimit -c 0
python=${PYTHON:-$(command -v python3)}
if (( EUID == 0 )) || [[ $python != /* || ! -x $python ]]; then exit 2; fi
base=$(cd -- "$(dirname -- "$0")/.." && pwd)
export PYTHONPATH="$base/src"
manual=0 count=1 control=0 revoke=0 views=0
lan= usb= ca= issuer= status=
network=()
stun=()
options=()
while (( $# )); do
    case "$1" in
        --manual) manual=1 ;;
        --ipv4-only) network=(--ipv4-only) ;;
        --count) count=$2; shift ;;
        --stun) stun+=(--stun "$2"); shift ;;
        --control) control=$2; shift; [[ $control =~ ^([1-9][0-9]?|100)$ ]] || exit 2 ;;
        --hold) [[ $2 =~ ^([0-9]|[1-8][0-9]|90)$ ]] || exit 2; options+=("$1" "$2"); shift ;;
        --on-demand) (( !views )) || exit 2; views=1 ;;
        --views)
            (( !views )) && [[ ${2:-} =~ ^([1-9]|[12][0-9]|30)$ ]] || exit 2
            views=$2; shift ;;
        --revoke-test) revoke=1; options+=("$1") ;;
        --lan) lan=$2; shift ;;
        --usb) usb=$2; shift ;;
        --ca) ca=$2; shift ;;
        --issuer) issuer=$2; shift ;;
        --status) status=$2; shift ;;
        -*) exit 2 ;;
        *) break ;;
    esac
    shift
done
if [[ $# != 2 || ! -f $ca || ! -f $issuer || ! -f $status || ! -d $1 || ! -d $2 ||
      -z $lan || -z $usb || $lan == "$usb" || ! $count =~ ^([1-9][0-9]?|100)$ ]] ||
   (( views > control || revoke && count != 1 || !control && ${#options[@]} )); then
    echo "用法: $0 --lan IFACE --usb IFACE [--ipv4-only] [--manual] [--count 1..100] [--stun URI] [--control 1..100 [--hold 0..90] [--on-demand | --views 1..30] [--revoke-test]] --ca CA --issuer PUB --status BIN A B" >&2
    exit 2
fi

limit=75
if (( control )); then
    options+=(--control "$control")
    if (( views )); then options+=(--views "$views"); fi
    limit=540
fi

home=$(mktemp -d /tmp/plaza-m3-field.XXXXXXXX)
jobs=()
cleanup() {
    for pid in "${jobs[@]}"; do
        kill "$pid" 2>/dev/null || true
        wait "$pid" 2>/dev/null || true
    done
    find "$home" -depth -delete
}
trap cleanup EXIT
trap 'exit 130' INT TERM
common=(--issuer "$issuer" --status "$status")
"$python" -BP -m plaza_mqtt direct prepare "${common[@]}" "$1" "$2" "$home/trial" >/dev/null
for ((i=1; i<=count; i++)); do
    mkdir -p "$home/$i/exchange"
done

# 由 mobile_netns.sh 的 setpriv 降权后运行。只用轮次标记做同步，不通过标记交换任何信令。
endpoint='
    side=$1 device=$2 home=$3 count=$4 manual=$5 python=$6 limit=$7
    shift 7
    result=0
    for ((i=1; i<=count; i++)); do
        round="$home/$i"
        touch "$round/$side.ready"
        for attempt in {1..1800}; do
            if [[ -e $home/stopped ]]; then exit 1; fi
            if [[ -e $round/A.ready && -e $round/B.ready ]]; then break; fi
            sleep 0.05
        done
        [[ -e $round/A.ready && -e $round/B.ready ]]
        carrier=()
        if (( manual )); then carrier=(--manual "$round/exchange"); fi
        timeout --kill-after=2 "$limit" "$python" -BP -m plaza_mqtt direct run "$@" \
            --side "$side" --trial "$home/trial" "${carrier[@]}" "$device" \
            >"$round/$side.jsonl" || result=1
        touch "$round/$side.done"
    done
    exit "$result"
'
run=("$home" "$count" "$manual" "$python" "$limit" "${common[@]}" --ca "$ca" "${stun[@]}" "${options[@]}")
wrapper=("$base/android/mobile_netns.sh" "${network[@]}")
"${wrapper[@]}" --macvlan "$lan" /bin/bash -euc "$endpoint" _ A "$1" "${run[@]}" >/dev/null &
jobs+=("$!")
"${wrapper[@]}" "$usb" /bin/bash -euc "$endpoint" _ B "$2" "${run[@]}" >/dev/null &
jobs+=("$!")

# 双方正常结束或失败都保留其已产生的事件。只输出受限统计字段和阶段名。
result=0
for ((i=1; i<=count; i++)); do
    round="$home/$i"
    # 一侧网络初始化失败时唤醒仍在屏障等待的对端，避免等待完整握手超时。
    while [[ ! -e $round/A.done || ! -e $round/B.done ]]; do
        pending=0
        for index in 0 1; do
            side=A
            if (( index )); then side=B; fi
            if [[ -e $round/$side.done ]]; then continue; fi
            if kill -0 "${jobs[$index]}" 2>/dev/null; then
                pending=1
            elif [[ ! -e $home/stopped ]]; then
                touch "$home/stopped"
            fi
        done
        if (( !pending )); then break; fi
        sleep 0.1
    done
    "$python" -IB "$base/tests/m4_report.py" "$round" "$i" "$control" "$revoke" "$views" || result=1
    if [[ ! -e $round/A.done || ! -e $round/B.done ]]; then
        result=1
        break
    fi
done
for pid in "${jobs[@]}"; do wait "$pid" || result=1; done
jobs=()
exit "$result"
