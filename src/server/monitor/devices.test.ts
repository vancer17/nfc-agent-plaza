/** 临时站点和真实 Unix 套接字，验证门店、会话、输入与边缘代理的隔离。 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GET, POST } from "@/app/api/merchant/shops/[id]/monitor/devices/route";
import { createShop } from "@/server/shops/store";
import { loginFixture } from "./session-fixture";

const site = "http://shop.test";
let root: string, shopId: string, other: string, cookie: string, server: Server;
let requests: unknown[];

/** 设备尚未添加的单店也能走正常经营者登录，在临时目录中模拟管理器。 */
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "devices-"));
  vi.stubEnv("SHOP_DATA_DIR", root);
  vi.stubEnv("PLAZA_MONITOR_CONFIG", join(root, "config.json"));
  const owner = "device-owner";
  cookie = loginFixture(owner).cookie;
  shopId = createShop(owner, { name: "一店", category: "restaurant" }).merchant.id;
  other = createShop(owner, { name: "二店", category: "restaurant" }).merchant.id;
  const config = join(root, "site.yaml");
  writeFileSync(config, JSON.stringify({ monitor: { site: { shopId } } }));
  vi.stubEnv("PLAZA_CONFIG_FILE", config);
  requests = [];
  server = createServer(/** 请求体只在临时测试服务内解析。 */ async (request, response) => {
    const data = [];
    for await (const chunk of request) data.push(chunk);
    const body = JSON.parse(Buffer.concat(data).toString("utf8"));
    requests.push(body);
    if (body.command.action === "discover") {
      response.writeHead(429).end(JSON.stringify({ error: "搜索过于频繁" }));
    } else {
      response.end(JSON.stringify({ version: 0, devices: [], canShare: true }));
    }
  });
  await new Promise<void>(/** 等待内核绑定私有套接字。 */ resolve => server.listen(join(root, "devices.sock"), resolve));
});

/** 每个测试结束即回收会话目录与监听。 */
afterEach(async () => {
  await new Promise<void>(/** 等待所有连接关闭。 */ resolve => server.close(/** 不保留监听句柄。 */ () => resolve()));
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

/** 以同一商户会话访问真实设备管理路由。 */
async function invoke(body?: unknown, id = shopId, origin = site, session = cookie): Promise<Response> {
  const request = new Request(site + "/api/merchant/shops/" + id + "/monitor/devices", {
    method: body ? "POST" : "GET", body: JSON.stringify(body),
    headers: { origin, cookie: session, "content-type": "application/json" },
  });
  return (body ? POST : GET)(request, { params: Promise.resolve({ id }) });
}

it("未绑定、未登录、跨站、非本店和伪造请求不触达边缘服务", async () => {
  expect((await invoke(undefined, other)).status).toBe(403);
  expect((await invoke(undefined, shopId, site, "")).status).toBe(401);
  expect((await invoke({ action: "discover" }, shopId, "https://other.test")).status).toBe(403);
  expect((await invoke(undefined, "missing")).status).toBe(404);
  expect((await invoke({ action: "discover", shopId })).status).toBe(422);
  expect((await invoke({ action: "share", version: 0, id: "cam" + "1".repeat(16), reader: "0.0.0.0/0" })).status).toBe(422);
  expect(requests).toHaveLength(0);
});

it("空站点可管理，转发摘要和过载提示，不把会话原文传给管理器", async () => {
  const listing = await invoke();
  expect(listing.status).toBe(200);
  expect(listing.headers.get("cache-control")).toBe("private, no-store");
  expect(requests).toEqual([{ shopId, session: expect.stringMatching(/^[a-f0-9]{64}$/), command: { action: "list" } }]);
  const busy = await invoke({ action: "discover" });
  expect(busy.status).toBe(429);
  expect(await busy.json()).toMatchObject({ error: "搜索过于频繁" });
});
