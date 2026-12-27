/** 局域网代理仅向手机转发顾客流量。测试使用本机回环和独立临时信任目录。 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { get } from "node:https";
import { once } from "node:events";
import { publicPath, startLan } from "./lan.mjs";

test("只接受公开页面和顾客接口", /** 保护账号、管理页面和非规范路径。 */ () => {
  for (const path of ["/s/shop", "/t/CARD/experience", "/api/a3/cards/id", "/api/generate", "/_next/static/css/main.css"]) {
    assert(publicPath(path));
  }
  for (const path of ["/api/auth/register", "/merchant", "/login", "/api/b2/tasks", "/api/merchant/shops",
    "/s/../login", "/s/%2e%2e/login", "/s//login"]) assert(!publicPath(path));
});

test("临时 TLS 入口校验 Origin，仅传递匿名 Cookie", /** 请求真实的本地 HTTPS 入口并检查上游。 */ async t => {
  const root = mkdtempSync(join(tmpdir(), "plaza-https-"));
  const web = createServer(/** 返回代理后的匿名会话。 */ (req, res) => res.end([req.headers.cookie, req.headers["next-router-segment-prefetch"]].join(" ")));
  web.listen(0, "127.0.0.1");
  await once(web, "listening");
  t.after(/** 清理测试服务、签发凭据。 */ () => {
    web.close();
    rmSync(root, { recursive: true, force: true });
  });
  const endpoint = web.address();
  assert(endpoint && typeof endpoint === "object");
  const { server, origin } = await startLan(root, "127.0.0.1", endpoint.port, 0);
  t.after(/** 不保留代理监听。 */ () => { server.close(); });
  /** 模拟已信任本机证书的浏览器。@param {string} path 请求路径 @param {string} [from] 来源 */
  async function check(path, from = origin) {
    const req = get(origin + path, { ca: readFileSync(join(root, "lan/ca.pem")),
      headers: { cookie: "plaza_session=merchant; a2_device=guest", origin: from, "next-router-segment-prefetch": "/_tree" } });
    const [response] = await once(req, "response");
    let value = "";
    for await (const chunk of response) value += chunk;
    return [response.statusCode, value];
  }
  assert.deepEqual(await check("/api/a2/library"), [200, "a2_device=guest /_tree"]);
  assert.deepEqual(await check("/api/merchant/shops"), [403, ""]);
  assert.deepEqual(await check("/api/generate", "https://example.org"), [403, ""]);
});
