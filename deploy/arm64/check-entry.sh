#!/usr/bin/env bash
# 在门店局域网以盒子的当前私网 IPv4 验收顾客端和工作台，不借助 SSH、DNS 或代理。
set -euo pipefail
if [[ $# != 1 ]] || ! python3 - "$1" <<'PY'
from ipaddress import IPv4Address, IPv4Network
import sys

try:
    ip = IPv4Address(sys.argv[1])
except ValueError:
    sys.exit(1)
sys.exit(not any(ip in IPv4Network(net) for net in ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16")))
PY
then
    echo '用法：check-entry.sh 盒子的当前私网IPv4地址' >&2
    exit 2
fi
base="http://$1"
# 不加载个人 curl 配置，不自动跟随重定向，避免访问意外的域名或端口。
options=(-q --noproxy '*' --proto '=http' --connect-timeout 5 --max-time 12 -sS -o /dev/null)

# 单店可跳到当前盒子的门店页，多店直接显示选择页。拒绝网关跳往域名、HTTPS 或其他主机。
function check_home() {
    local result target
    result=$(curl "${options[@]}" -w '%{http_code} %{redirect_url}' "$base/")
    if [[ "$result" == "307 $base/s/"* ]]; then
        target=${result#307 }
        [[ ${target#"$base/s/"} =~ ^[A-Za-z0-9_-]+$ ]] || { echo '门店地址异常' >&2; return 1; }
        result=$(curl "${options[@]}" -w '%{http_code} %{redirect_url}' "$target")
    fi
    [[ "$result" == '200 ' ]] || { echo "顾客首页异常，HTTP ${result%% *}" >&2; return 1; }
}

# 核实没有登录时由业务系统要求登录。仅发起不带凭据、无写入的读取。
function check_workspace() {
    local target
    target=$(curl "${options[@]}" -w '%{http_code} %{redirect_url}' "$base/merchant")
    [[ "$target" == "307 $base/login?next=%2Fmerchant" || "$target" == "307 $base/login?next=/merchant" ]] || {
        echo '工作台没有转到同站登录页' >&2; return 1;
    }
    target=$(curl "${options[@]}" -e "$base/login?next=%2Fmerchant" -w '%{http_code} %{redirect_url}' "$base/")
    [[ "$target" == "302 $base/plaza" ]] || { echo '返回广场未命中本站广场' >&2; return 1; }
    expect_status 200 /login
    expect_status 200 /plaza
    expect_status 200 '/_next/image?url=%2Fimages%2Fnfc-fold-base.webp&w=48&q=75'
    expect_status 200 /api/auth/session
    expect_status 401 /api/auth/devices
    expect_status 401 /api/merchant/shops
    expect_status 401 '/api/a2/library?contentScope=merchant'
}

# 确认登录页、经营接口和内部执行接口得到各自预期的状态码。
function expect_status() {
    local expected=$1 path=$2 code
    shift 2
    code=$(curl "${options[@]}" -w '%{http_code}' "$@" "$base$path")
    [[ "$code" == "$expected" ]] || { echo "$path 返回 HTTP $code，预期 $expected" >&2; return 1; }
}

check_home
check_workspace
expect_status 421 / -H 'Host: wrong.invalid'
expect_status 421 /merchant -H "Host: $1:3189"
# Next.js 为路由生成 OPTIONS 响应。网关无需再登记每个业务接口支持的方法。
expect_status 204 /api/a5/call -X OPTIONS
expect_status 404 '/_next/image?url=%2Fapi%2Fmerchant%2Fshops&w=48&q=75'
for path in /api/internal/b1/execution /api/internal/b1/analysis /api/b1/store-tools /_gateway/ready; do
    expect_status 404 "$path" -H 'X-Forwarded-For: 127.0.0.1' -H 'X-Plaza-Local-Peer: 1'
done
echo "顾客入口 $base/ 可用，$base/merchant 要求登录，工作台数据受保护，内部执行接口未开放"
