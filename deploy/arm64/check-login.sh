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

// 浏览器实际走局域网网关，切换 credentials 可在同一次预览中验证未登录访问。
function postStatus(page, path, body, credentials = "same-origin") {
  return page.evaluate(async ({ path, body, credentials }) => (await fetch(path, {
    method: "POST", credentials, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  })).status, { path, body, credentials });
}

/**
 * 通过同一浏览器的商家和顾客入口检查创作会话隔离。
 * @param {import("playwright-core").Page} page 已登录的工作台页面
 * @param {import("playwright-core").BrowserContext} context 共享两种身份的浏览器环境
 * @returns {Promise<void>} 检查失败时中止验收
 */
async function checkContentSessions(page, context) {
  const projects = "/api/a2/projects";
  const merchant = projects + "?contentScope=merchant";
  const status = path => page.evaluate(async url => (await fetch(url)).status, path);
  const hasGuest = async () => (await context.cookies()).some(c => c.name === "a2_device");
  assert.equal(await status(merchant), 200);
  assert.equal(await hasGuest(), false);
  assert.equal(await status(projects), 200);
  assert.equal(await hasGuest(), true, "顾客入口应签发独立的匿名会话");
  assert.equal(await status(merchant), 200);
  assert.equal(await status(merchant + "&contentScope=customer"), 400);
  console.log("商家和顾客共用浏览器时的内容身份检查通过");
}

// 接通和挂断走真实按钮，其间只读通话状态，不向模型提交问题。
async function checkPreview(page) {
  assert.equal(await postStatus(page, "/api/merchant/shops", { name: "接待预览测试", category: "other" }), 201);
  await page.goto("/agents/tap-manager");
  await page.getByLabel("经营内容", { exact: true }).fill("尚未发布的接待介绍");
  await page.getByRole("button", { name: "预览接待", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "预览小禾接待" });
  const connecting = page.waitForResponse("**/api/a5/call");
  await dialog.getByRole("button", { name: "打字聊" }).click();
  const opened = await connecting;
  assert.equal(opened.status(), 200, "已登录的经营者应能接通预览");
  const { callId } = await opened.json();
  assert.equal(await postStatus(page, "/api/a5/state", { callId }), 200);
  assert.equal(await postStatus(page, "/api/a5/call", opened.request().postDataJSON(), "omit"), 401);
  assert.equal(await postStatus(page, "/api/a5/state", { callId }, "omit"), 403);
  const closing = page.waitForResponse("**/api/a5/close");
  await dialog.getByRole("button", { name: "挂断" }).click();
  assert.equal((await closing).status(), 200);
  await page.goto("/merchant");
  console.log("商家预览接通、状态查询、匿名访问限制和挂断通过");
}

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
    if (previous === "none") {
      await checkContentSessions(page, context);
      await checkPreview(page);
    }
    await menu.click();
    await page.getByRole("button", { name: "退出登录", exact: true }).click();
    await page.waitForURL(baseURL + "/plaza");
    assert.equal(await page.evaluate(async () => (await fetch("/api/merchant/shops")).status), 401);
    if (previous === "none") {
      assert.equal(await page.evaluate(async () => (await fetch("/api/a2/projects?contentScope=merchant")).status), 401);
      assert.equal(await page.evaluate(async () => (await fetch("/api/a2/projects")).status), 200);
    }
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
