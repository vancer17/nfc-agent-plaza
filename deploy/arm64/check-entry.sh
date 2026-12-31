#!/usr/bin/env bash
# 在门店网段验收真实证书与顾客边界。固定连接设备 IP，另验 DNS，避免把开发机的代理当作盒子。
set -euo pipefail
host=a8f3c21d.lan.yizuxing.com
ip=192.168.10.84
options=(--noproxy '*' --connect-timeout 5 --max-time 12 --resolve "$host:443:$ip" --resolve "$host:80:$ip" -sS)

# 检查指定方法和入口，不发真实业务请求或身份凭证。
function expect_http() {
    local code
    code=$(curl "${options[@]}" -o /dev/null -w '%{http_code}' "${@:2}")
    test "$code" = "$1" || { echo "期望 HTTP $1，实际为 $code" >&2; exit 1; }
}
for entry in "$ip" "$host"; do
    target=$(curl "${options[@]}" -o /dev/null -w '%{http_code} %{redirect_url}' "http://$entry/t/probe?source=test")
    test "$target" = "308 https://$host/t/probe?source=test"
    expect_http 405 -X POST "http://$entry/"
done
expect_http 200 -L --proto-redir '=https' "https://$host/"
for path in /admin /merchant/stores /api/auth/session /api/merchant/shops /api/internal/b1/execution /api/b1/store-tools /_gateway/ready; do
    expect_http 404 -H 'X-Forwarded-For: 127.0.0.1' "https://$host$path"
done
expect_http 404 "https://$host/api/a2/library?contentScope=merchant"
echo '证书、HTTPS 跳转、顾客入口、管理和内部接口边界正常'
