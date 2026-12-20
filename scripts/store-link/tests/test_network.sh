#!/bin/bash
# P2-R1 隔离联调。两个独立 netns 无默认路由，真实 TLS Broker 仅在临时网络中运行。
# 可替换端点脚本。两端均传入临时根目录、A 或 B 以及后续参数。COORDINATOR 只接收根目录。
set -euo pipefail
umask 077
ulimit -c 0
base=$(cd -- "$(dirname -- "$0")/.." && pwd)
python=${PYTHON:-$(command -v python3)}
entry=${1:-$base/tests/test_network_peer.py}
if (( $# )); then shift; fi
if (( EUID == 0 )) || [[ $python != /* || ! -x $python || ! -f $entry ]]; then exit 2; fi
entry=$(realpath "$entry")
limit=120
if [[ ${SERVICE_WINDOW:-} == 1 && $entry == "$base/tests/test_service_peer.py" ]]; then limit=690; fi
if [[ $entry == "$base/tests/test_network_scale.py" ]]; then limit=360; fi
export PYTHONPATH="$base/src:$base/../store-interconnect/src:$base/tests"
prefix=${MOSQUITTO_ROOT:-}
broker="$prefix/usr/sbin/mosquitto"
passwd="$prefix/usr/bin/mosquitto_passwd"
libs=
if [[ -n $prefix ]]; then libs="$prefix/usr/lib/$(uname -m)-linux-gnu"; fi
if [[ $broker != /* || ! -x $broker || ! -x $passwd ]]; then
    echo "请检查 Mosquitto 安装或设置 MOSQUITTO_ROOT" >&2
    exit 2
fi
home=$(mktemp -d /tmp/plaza-r1.XXXXXXXX)
coordinator=
cleanup() {
    if [[ -n $coordinator ]]; then
        kill "$coordinator" 2>/dev/null || true
        wait "$coordinator" 2>/dev/null || true
    fi
    find "$home" -depth -delete
}
trap cleanup EXIT
trap 'exit 130' INT TERM
"$python" -BP "$base/tests/test_network_lab.py" "$home" >"$home/issuer.log"
LD_LIBRARY_PATH="$libs" "$passwd" -U "$home/passwords"
(
    cd "$home"
    openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes \
        -keyout ca.key -out ca.crt -days 1 -subj '/CN=Plaza R1 Lab' \
        -addext 'basicConstraints=critical,CA:TRUE' 2>ca.log
    openssl req -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes \
        -keyout broker.key -out broker.csr -subj '/CN=localhost' \
        -addext 'subjectAltName=DNS:localhost' -addext 'extendedKeyUsage=serverAuth' 2>csr.log
    openssl x509 -req -in broker.csr -CA ca.crt -CAkey ca.key -CAcreateserial \
        -days 1 -copy_extensions copy -out broker.crt 2>cert.log
    printf 'pattern write plaza/v1/%%u/+/+\npattern read plaza/v1/+/%%u/+\n' >acl
    cat >broker.conf <<CONFIG
allow_anonymous false
persistence false
password_file $home/passwords
acl_file $home/acl
log_dest none
connection_messages false
listener 8883 127.0.0.1
certfile $home/broker.crt
keyfile $home/broker.key
tls_version tlsv1.2
listener 8883 192.0.2.1
certfile $home/broker.crt
keyfile $home/broker.key
tls_version tlsv1.2
CONFIG
)
if [[ -n ${COORDINATOR:-} ]]; then
    /usr/bin/timeout --kill-after=3 "$((limit + 10))" "$python" -BPu "$COORDINATOR" "$home" &
    coordinator=$!
fi
isolate=$(cat <<'ISOLATE'
set -euo pipefail
uid=$1 gid=$2 home=$3 python=$4 libs=$5 broker=$6 entry=$7
drop=(/usr/bin/setpriv --reuid="$uid" --regid="$gid" --clear-groups --no-new-privs
    /usr/bin/env -i HOME="$home" TMPDIR="$home" LANG=C.UTF-8 PATH=/usr/bin:/bin PYTHONPATH="$8")
lifetime=$9
shift 9
first=$(readlink /proc/self/ns/net)
/usr/bin/unshare --net "${drop[@]}" /bin/sleep "$lifetime" &
pid=$!
for attempt in {1..100}; do
    if [[ $(readlink "/proc/$pid/ns/net") != "$first" ]]; then break; fi
    sleep 0.02
done
other=(/usr/bin/nsenter --no-fork -t "$pid" --net)
test "$("${other[@]}" readlink /proc/self/ns/net)" != "$first"
ip link add edge1 type veth peer name edge2 netns "$pid"
for number in 1 2; do
    ns=()
    if (( number == 2 )); then ns=("${other[@]}"); fi
    "${ns[@]}" ip link set lo up
    "${ns[@]}" ip link set "edge$number" addrgenmode none
    "${ns[@]}" ip link set "edge$number" up
    "${ns[@]}" ip address add "192.0.2.$number/24" dev "edge$number"
    "${ns[@]}" ip -6 address add "2001:db9:ac::$number/64" dev "edge$number" nodad
    for version in -4 -6; do test -z "$("${ns[@]}" ip "$version" route show default)"; done
done
"${drop[@]}" /usr/bin/env LD_LIBRARY_PATH="$libs" "$broker" -c "$home/broker.conf" &
broker_pid=$!
"${other[@]}" "${drop[@]}" /usr/bin/systemd-socket-activate -l 127.0.0.1:8883 \
    /usr/lib/systemd/systemd-socket-proxyd '192.0.2.1:8883' 2>/dev/null &
proxy=$!
for attempt in {1..100}; do
    kill -0 "$broker_pid" "$proxy"
    if [[ -n $(ss -H -ltn 'sport = :8883') && -n $("${other[@]}" ss -H -ltn 'sport = :8883') ]]; then break; fi
    sleep 0.02
done
test -n "$(ss -H -ltn 'sport = :8883')"
test -n "$("${other[@]}" ss -H -ltn 'sport = :8883')"
"${other[@]}" "${drop[@]}" /usr/bin/env BROKER_PID="$broker_pid" "$python" -BPu "$entry" "$home" B "$@" &
b=$!
"${drop[@]}" /usr/bin/env BROKER_PID="$broker_pid" "$python" -BPu "$entry" "$home" A "$@" &
a=$!
wait -n -p finished "$a" "$b"
if [[ $finished == "$a" ]]; then wait "$b"; else wait "$a"; fi
ISOLATE
)
sudo -n /usr/bin/timeout --kill-after=3 "$limit" \
    /usr/bin/unshare --net --mount --pid --mount-proc --fork --kill-child \
    /bin/bash -euc "$isolate" _ "$(id -u)" "$(id -g)" "$home" "$python" "$libs" \
    "$broker" "$entry" "$PYTHONPATH" "$((limit + 10))" "$@"
if [[ -n $coordinator ]]; then
    wait "$coordinator"
    coordinator=
fi
