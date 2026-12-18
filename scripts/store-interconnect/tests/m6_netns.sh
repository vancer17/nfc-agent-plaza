#!/bin/bash
# P2-R0-M6 多店实测。A 端聚合所有门店，B 端运行总部，IPv6 veth 只连这两个网络。
# 本地使用第三个独立 netns 运行临时 Broker，仅 --cloud 允许一个店通过固定信令出口。
set -euo pipefail
umask 077
ulimit -c 0

usage() {
    echo "用法: $0 --stores 1..50 [--aggregate-approved | --isolation] 或 --stores 1 --cloud [--aggregate-approved] --ca CA --issuer PIN --status STATUS A B" >&2
    exit 2
}

python=${PYTHON:-$(command -v python3)}
if (( EUID == 0 )) || [[ $python != /* || ! -x $python ]]; then usage; fi
base=$(cd -- "$(dirname -- "$0")/.." && pwd)
export PYTHONPATH="$base/src"
lab="$base/tests/m6_lab.py"
proxy=/usr/lib/systemd/systemd-socket-proxyd
test -x "$proxy"
stores= ca= issuer= status=
cloud=0 isolation=0 aggregate=0
while [[ ${1:-} == -* ]]; do
    case "$1" in
        --stores) stores=${2:-}; shift ;;
        --isolation) isolation=1 ;;
        --aggregate-approved) aggregate=1 ;;
        --cloud) cloud=1 ;;
        --ca) ca=${2:-}; shift ;;
        --issuer) issuer=${2:-}; shift ;;
        --status) status=${2:-}; shift ;;
        *) usage ;;
    esac
    shift
done
[[ $stores =~ ^([1-9]|[1-4][0-9]|50)$ ]] || usage
if (( cloud )); then
    if (( stores != 1 || isolation )) ||
       [[ $# != 2 || ! -f $ca || ! -f $issuer || ! -f $status || ! -d $1 || ! -d $2 ]]; then usage; fi
else
    if [[ $# != 0 || -n $ca || -n $issuer || -n $status ]] ||
       (( isolation && (stores != 9 || aggregate) || !isolation && (stores > 8) != aggregate )); then usage; fi
fi

home=$(mktemp -d /tmp/plaza-m6.XXXXXXXX)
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
common=(--root "$home" --stores "$stores")
if (( aggregate )); then common+=(--aggregate-approved); fi
pool=()
broker= libs=
if (( cloud )); then
    common+=(--cloud --issuer "$issuer" --status "$status" --device-a "$1" --device-b "$2")
else
    if (( isolation )); then common+=(--isolation); fi
    # MOSQUITTO_ROOT 可指向未安装、只读解包的 Debian 目录。仅两个工具加载其中的库。
    prefix=${MOSQUITTO_ROOT:-}
    broker="$prefix/usr/sbin/mosquitto"
    passwd="$prefix/usr/bin/mosquitto_passwd"
    if [[ -n $prefix ]]; then libs="$prefix/usr/lib/$(uname -m)-linux-gnu"; fi
    [[ $broker == /* && -x $broker && -x $passwd ]] || {
        echo "缺少 Mosquitto 或 mosquitto_passwd，请检查 MOSQUITTO_ROOT" >&2
        exit 2
    }
    "$python" -IB "$lab" pool "$home" "$stores"
    pool=(--pool "$home/accounts.csv")
    LD_LIBRARY_PATH="$libs" "$passwd" -U "$home/passwords"
    ca="$home/ca.crt"
    (
        cd "$home"
        openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes \
            -keyout ca.key -out ca.crt -days 1 -subj '/CN=M6 Lab' \
            -addext 'basicConstraints=critical,CA:TRUE' 2>ca.log
        openssl req -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes \
            -keyout broker.key -out broker.csr -subj '/CN=localhost' \
            -addext 'subjectAltName=DNS:localhost' -addext 'extendedKeyUsage=serverAuth' 2>csr.log
        openssl x509 -req -in broker.csr -CA ca.crt -CAkey ca.key -CAcreateserial \
            -days 1 -copy_extensions copy -out broker.crt 2>cert.log
        rm ca.key
        printf 'pattern write plaza/v1/%%u/+/+\npattern read plaza/v1/+/%%u/+\n' >acl
        cat >broker.conf <<CONFIG
allow_anonymous false
persistence false
password_file $home/passwords
acl_file $home/acl
log_dest none
connection_messages false
listener 28883 127.0.0.1
protocol mqtt
certfile $home/broker.crt
keyfile $home/broker.key
tls_version tlsv1.2
listener 28084 127.0.0.1
protocol websockets
certfile $home/broker.crt
keyfile $home/broker.key
tls_version tlsv1.2
CONFIG
    )
fi
"$python" -BP -m plaza_mqtt fleet prepare "${common[@]}" "${pool[@]}"
if (( cloud )); then
    for side in A B; do
        target=$("$python" -BP "$lab" target "$ca" "$side")
        /usr/bin/systemd-socket-activate -l "$home/$side.sock" "$proxy" -c 1 "$target" 2>/dev/null &
        proxies+=("$!")
        for attempt in {1..100}; do
            if [[ -S $home/$side.sock ]]; then break; fi
            sleep 0.02
        done
        test -S "$home/$side.sock"
    done
else
    rm "$home/accounts.csv"
fi

# PID 1 仅配置隔离网络、调度及回收子进程。所有代理、Broker 和端点均降权运行。
isolate=$(cat <<'ISOLATE'
set -euo pipefail
uid=$1 gid=$2 host_net=$3 base=$4 home=$5 python=$6 proxy=$7 broker=$8 libs=$9
shift 9
drop=(/usr/bin/setpriv --reuid="$uid" --regid="$gid" --clear-groups --no-new-privs
      /usr/bin/env -i HOME="$home" TMPDIR="$home" LANG=C.UTF-8 PATH=/usr/bin:/bin PYTHONPATH="$base/src")
first=$(readlink /proc/self/ns/net)
test "$first" != "$host_net"
new_network() {
    local attempt
    /usr/bin/unshare --net "${drop[@]}" /bin/sleep 130 &
    pid=$!
    for attempt in {1..100}; do
        if [[ $(readlink "/proc/$pid/ns/net") != "$first" ]]; then break; fi
        sleep 0.02
    done
    ns=(/usr/bin/nsenter --no-fork -t "$pid" --net)
    net=$("${ns[@]}" readlink /proc/self/ns/net)
    test "$net" != "$first" && test "$net" != "$host_net" || exit 2
}
check_network() {
    local version
    "${ns[@]}" ip link set lo up
    for version in -4 -6; do
        test -z "$("${ns[@]}" ip "$version" route show default)"
    done
}
check_listener() {
    local attempt
    for attempt in {1..150}; do
        kill -0 "$1"
        if [[ -n $("${ns[@]}" ss -H -ltn "sport = :$2") ]]; then return; fi
        sleep 0.02
    done
    echo "隔离监听器未就绪" >&2
    exit 1
}
new_network
other=("${ns[@]}")
second=$net
ip link add edge1 type veth peer name edge2 netns "$pid"
if [[ -n $broker ]]; then
    new_network
    test "$net" != "$second"
    check_network
    "${ns[@]}" "${drop[@]}" /usr/bin/env LD_LIBRARY_PATH="$libs" "$broker" -c "$home/broker.conf" &
    broker_pid=$!
    for side in A B; do
        port=28883
        if [[ $side == B ]]; then port=28084; fi
        check_listener "$broker_pid" "$port"
        "${ns[@]}" "${drop[@]}" /usr/bin/systemd-socket-activate -l "$home/$side.sock" \
            "$proxy" -c 64 "127.0.0.1:$port" 2>/dev/null &
        for attempt in {1..100}; do
            if [[ -S $home/$side.sock ]]; then break; fi
            sleep 0.02
        done
        test -S "$home/$side.sock"
    done
fi
for number in 1 2; do
    ns=() side=A port=28883
    if (( number == 2 )); then ns=("${other[@]}"); side=B; port=28084; fi
    "${ns[@]}" ip link set "edge$number" addrgenmode none
    "${ns[@]}" ip link set "edge$number" up
    "${ns[@]}" ip -6 address add "2001:db9:ac::$number/64" dev "edge$number" nodad
    check_network
    "${ns[@]}" "${drop[@]}" /usr/bin/systemd-socket-activate -l "127.0.0.1:$port" \
        "$proxy" -c 64 "$home/$side.sock" 2>/dev/null &
    check_listener "$!" "$port"
done
measure=("$python" -IB "$base/tests/m6_lab.py" measure "$home")
run=("$python" -BPu -m plaza_mqtt fleet run "$@")
"${other[@]}" "${drop[@]}" "${measure[@]}" B "${run[@]}" --side B --via 28084 &
headquarters=$!
"${drop[@]}" "${measure[@]}" A "${run[@]}" --side A --via 28883 &
stores=$!
wait -n -p finished "$headquarters" "$stores"
if [[ $finished == "$stores" ]]; then wait "$headquarters"; else wait "$stores"; fi
ISOLATE
)
sudo -n /usr/bin/timeout --kill-after=3 120 \
    /usr/bin/unshare --net --mount --pid --mount-proc --fork --kill-child \
    /bin/bash -euc "$isolate" _ "$(id -u)" "$(id -g)" "$(readlink /proc/self/ns/net)" \
    "$base" "$home" "$python" "$proxy" "$broker" "$libs" "${common[@]}" --ca "$ca" &
runner=$!
result=0
wait "$runner" || result=$?
runner=
"$python" -IB "$base/tests/m6_report.py" "${common[@]}" || result=1
if (( result )); then
    for side in A B; do
        "$python" -IB "$lab" diagnose "$home" "$side"
    done
fi
exit "$result"
