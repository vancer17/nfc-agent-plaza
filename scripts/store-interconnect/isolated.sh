#!/bin/bash
# 邮箱联调与真实收信试验共用的媒体沙箱。外部账号只在父进程内使用。
set -euo pipefail
umask 077
ulimit -c 0
python=${PYTHON:-$(command -v python3)}
if (( EUID == 0 )) || [[ $python != /* || ! -x $python ]]; then exit 2; fi
limit=$1
shift
cd -- "$(dirname -- "$0")"
home=$(mktemp -d /tmp/store-interconnect.XXXXXXXX)
trap 'rm -rf -- "$home"' EXIT
# 特权阶段只运行系统命令。独立 PID 命名空间使超时或中断能回收所有测试子进程。
sudo -n /usr/bin/unshare --net --pid --fork --kill-child /bin/bash -euc '
  /usr/sbin/ip link set lo up
  /usr/sbin/ip link add dummy0 type dummy
  /usr/sbin/ip address add 192.0.2.15/24 dev dummy0
  /usr/sbin/ip link set dummy0 up
  test -z "$(/usr/sbin/ip -4 route show default)"
  test -z "$(/usr/sbin/ip -6 route show default)"
  exec /usr/bin/setpriv --reuid="$1" --regid="$2" --clear-groups --no-new-privs "${@:3}"
' _ "$(id -u)" "$(id -g)" /usr/bin/env -i HOME="$home" TMPDIR="$home" LANG=C.UTF-8 \
  PATH="${python%/*}:/usr/local/bin:/usr/bin:/bin" PYTHONPATH="$PWD/src" \
  /usr/bin/timeout --kill-after=5 "$limit" "$python" -B "$@"
