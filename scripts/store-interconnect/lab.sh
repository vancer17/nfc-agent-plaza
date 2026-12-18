#!/bin/bash
# P2-R0 实验入口。只在一次性 Linux 网络命名空间配置两个虚拟接口，
# 随后降回调用者身份，使用临时 HOME 运行 GreenMail 和两端 RPC 联调。
set -euo pipefail
umask 077
ulimit -c 0

rounds=${1:-5}
scenario=${2:-idle}
if (( EUID == 0 || $# > 2 )) || [[ $scenario != idle && $scenario != poll ]] || [[ ! $rounds =~ ^[1-9][0-9]{0,2}$ ]]; then
  echo "请用普通用户执行 lab.sh [轮次 1-999] [idle|poll]" >&2
  exit 2
fi
python=${PYTHON:-$(command -v python3 || true)}
java=${JAVA_BIN:-$(command -v java || true)}
jar=${GREENMAIL_JAR:?请指定 GreenMail Standalone 2.1.18 的绝对路径}
if [[ $python != /* || ! -x $python || $java != /* || ! -x $java || $jar != /* || ! -f $jar || ! -r $jar ]]; then
  echo "请检查 PYTHON、JAVA_BIN 和 GREENMAIL_JAR 的绝对路径及访问权限" >&2
  exit 2
fi

cd -- "$(dirname -- "$0")"
PYTHON="$python" exec ./isolated.sh "$((60 + rounds * 30))" lab_proxy.py "$java" "$jar" "$rounds" "$scenario"
