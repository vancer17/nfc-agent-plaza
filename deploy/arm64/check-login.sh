#!/usr/bin/env bash
# 在独立网络和内存空库中用真实 Chromium 检查 HTTP 登录，不挂载现场账号、数据或密钥。
set -euo pipefail
config=${1:-"$(dirname "$0")/Caddyfile"}
image=${PLAZA_WEB_IMAGE:-$(docker inspect --format '{{.Image}}' plaza-q1-web-1)}
temp=$(mktemp)
web=
gateway=
function cleanup() {
    if [[ -n $gateway ]]; then docker rm -f "$gateway" >/dev/null; fi
    if [[ -n $web ]]; then docker rm -f "$web" >/dev/null; fi
    rm -f "$temp"
}
trap cleanup EXIT

# 浏览器仍按普通局域网 HTTP 判定 Cookie 的安全属性，实际流量全部留在容器回环网卡。
sed 's/^[[:space:]]*bind {[$]PLAZA_LAN_IP}/    bind 127.0.0.2/' "$config" >"$temp"
chmod 644 "$temp"
web=$(docker run -d --rm --pull never --network none --memory 1g --cap-drop ALL --read-only \
    --tmpfs /tmp:size=128m,mode=1777 --tmpfs /app/.next/cache:uid=1000,gid=1000,size=16m \
    -e SHOP_DATA_DIR=/tmp/shop -e A2_DATA_DIR=/tmp/a2 "$image" \
    node node_modules/next/dist/bin/next start --hostname 127.0.0.1 --port 3189)
gateway=$(docker run -d --rm --pull never --network "container:$web" --cap-drop ALL --cap-add NET_BIND_SERVICE \
    -e PLAZA_LAN_IP=192.168.42.9 -e PLAZA_LAN_CIDR=127.0.0.0/24 \
    -v "$temp:/etc/caddy/Caddyfile:ro" caddy:2.11.2-alpine)
docker exec "$web" curl -qfs --retry 12 --retry-connrefused --retry-delay 1 --max-time 3 \
    -o /dev/null http://127.0.0.1:3189/api/auth/session

docker exec -i -e HOME=/tmp "$web" node --input-type=module - <<'JS'
import assert from "node:assert/strict";
import { chromium } from "playwright-core";

const local = "http://127.0.0.1:3189";
const baseURL = "http://192.168.42.9";
const username = "lan-check", password = crypto.randomUUID();
const signup = await fetch(local + "/api/auth/register", {
  method: "POST", headers: { Origin: local, "Content-Type": "application/json" },
  body: JSON.stringify({ username, password, displayName: "回归测试", setup: true }),
});
assert.equal(signup.status, 201);
const browser = await chromium.launch({ executablePath: "/usr/bin/chromium",
  args: ["--no-proxy-server", "--host-resolver-rules=MAP 192.168.42.9 127.0.0.2"] });
try {
  for (const previous of ["none", "https", "http"]) {
    const context = await browser.newContext({ baseURL, locale: "zh-CN" });
    if (previous !== "none") {
      await context.addCookies([{ url: previous + "://192.168.42.9/", name: "plaza_session",
        value: "e".repeat(64), secure: previous === "https", httpOnly: true, sameSite: "Lax" }]);
    }
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    await page.goto("/merchant");
    assert.equal(await page.evaluate(() => isSecureContext), false);
    await page.locator("[name=username]").fill(username);
    await page.locator("[name=password]").fill(password);
    if (previous === "https") await page.locator("[name=remember]").check();
    await page.getByRole("button", { name: "登录", exact: true }).click();
    await page.waitForURL(baseURL + "/merchant");
    await page.reload();
    const menu = page.getByRole("button", { name: "账号菜单，回归测试" });
    await menu.waitFor();
    assert.equal(await page.evaluate(async () => (await fetch("/api/merchant/shops")).status), 200);
    await menu.click();
    await page.getByRole("button", { name: "退出登录", exact: true }).click();
    await page.waitForURL(baseURL + "/plaza");
    assert.equal(await page.evaluate(async () => (await fetch("/api/merchant/shops")).status), 401);
    if (previous === "https") {
      assert.ok((await context.cookies()).some(c => c.name === "plaza_session" && c.secure));
    }
    await context.close();
    console.log("登录、刷新和退出通过，历史 Cookie", previous);
  }
} finally {
  await browser.close();
}
JS
