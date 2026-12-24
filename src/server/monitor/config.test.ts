/** 监控配置接口集成测试。使用临时门店库、私有机位列表和真实监控会话，不连接外部设备。 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { POST as unlock } from "@/app/api/merchant/monitor-session/route";
import { GET, PUT } from "@/app/api/merchant/shops/[id]/monitor/route";
import { POST as playback } from "@/app/api/merchant/shops/[id]/monitor/playback/route";
import type { MonitorConfig } from "@/domain/monitor";
import { createShop } from "@/server/shops/store";
import { readMonitorConfig } from "./repository";

const owner = "monitor-owner";
const site = "http://site.test";
const accessKey = "a".repeat(48);
const config: MonitorConfig = {
  version: 0, layout: 2,
  cameras: [{ id: "one", name: "正门", group: "前场", sourceId: "door", enabled: true }],
  order: ["one"],
};
let directory: string;
let shopId: string;
let otherId: string;
let cookie: string;

/** 用测试地址模拟源的登记与撤销，保留另一个门店的机位以检查跨店隔离。 */
function setSources(includeDoor: boolean, key: string = accessKey): void {
  const sources = [
    { id: "back", label: "其他门店", shopId: otherId, main: "rtsp://camera.test/back" },
    { id: "area", label: "店内", shopId, main: "rtsp://camera.test/area" },
  ];
  const door = { id: "door", label: "入口", shopId, main: "rtsp://camera.test/door", sub: "rtsp://camera.test/low" };
  writeFileSync(join(directory, "monitor", "config.json"),
    JSON.stringify({ accessKey: key, sources: includeDoor ? [door, ...sources] : sources }), { mode: 0o600 });
}

/** 以真实请求对象调用单店接口，允许覆盖会话和来源验证异常路径。 */
function call(body?: unknown, headers: Record<string, string> = {}): Promise<Response> {
  const context = { params: Promise.resolve({ id: shopId }) };
  const request = new Request(`${site}/api/merchant/shops/${shopId}/monitor`, {
    method: body === undefined ? "GET" : "PUT",
    headers: { "content-type": "application/json", origin: site, cookie, ...headers },
    body: JSON.stringify(body),
  });
  return body === undefined ? GET(request, context) : PUT(request, context);
}

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), "shop-monitor-api-"));
  vi.stubEnv("SHOP_DATA_DIR", directory);
  vi.stubEnv("DEMO_MERCHANT_OWNER", owner);
  shopId = createShop(owner, { name: "一店", category: "restaurant" }).merchant.id;
  otherId = createShop(owner, { name: "二店", category: "restaurant" }).merchant.id;
  mkdirSync(join(directory, "monitor"), { mode: 0o700 });
  setSources(true);
  const response = await unlock(new Request(site + "/api/merchant/monitor-session", {
    method: "POST", headers: { origin: site, "content-type": "application/json" }, body: JSON.stringify({ accessKey }),
  }));
  expect(response.ok).toBe(true);
  cookie = response.headers.get("set-cookie")?.split(";")[0] ?? "";
  expect(cookie).toBeTruthy();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  rmSync(directory, { recursive: true, force: true });
});

it("读写接口都限制会话、请求来源与门店归属，只向客户端返回本店源别名", async () => {
  const first = await call();
  expect(first.headers.get("Cache-Control")).toBe("private, no-store");
  const payload = await first.json();
  expect(payload.sources).toEqual(expect.arrayContaining([
    { id: "door", label: "入口", hasSub: true },
    { id: "area", label: "店内", hasSub: false },
  ]));
  expect(payload.sources).toHaveLength(2);
  expect(JSON.stringify(payload)).not.toContain(accessKey);
  expect(JSON.stringify(payload)).not.toContain("rtsp://");
  for (const body of [undefined, config]) {
    const unauthorized = await call(body, { cookie: "" });
    expect(unauthorized.status).toBe(401);
    expect(unauthorized.headers.get("Cache-Control")).toBe("private, no-store");
    expect((await call(body, { origin: "https://outside.test" })).status).toBe(403);
  }
  vi.stubEnv("DEMO_MERCHANT_OWNER", "another-owner");
  expect((await call()).status).toBe(404);
  expect((await call(config)).status).toBe(404);
  expect(readMonitorConfig(owner, shopId).version).toBe(0);
});

it("拒绝未知源、重复机位、损坏的排列和原始地址，且不能用旧版本覆盖保存结果", async () => {
  const camera = config.cameras[0];
  for (const invalid of [
    { ...config, cameras: [{ ...camera, sourceId: "back" }] },
    { ...config, cameras: [{ ...camera, main: "rtsp://camera.test/private" }] },
    { ...config, cameras: [{ ...camera, name: "rtsps://camera.test" }] },
    { ...config, cameras: [{ ...camera, group: "rtsp://camera.test" }] },
    { ...config, cameras: [camera, { ...camera, id: "two" }], order: ["one", "two"] },
    { ...config, cameras: [camera, { ...camera, sourceId: "area" }], order: ["one", "one"] },
    { ...config, order: ["wrong"] },
    { ...config, layout: 7 },
  ]) {
    const response = await call(invalid);
    expect(response.status).toBe(422);
    expect(await response.text()).not.toContain("camera.test");
  }
  const saved = await call(config);
  expect(saved.status).toBe(200);
  expect(saved.headers.get("Cache-Control")).toBe("private, no-store");
  expect((await saved.json()).config).toEqual({ ...config, version: 1 });
  expect((await call(config)).status).toBe(409);
  expect((await (await call()).json()).config).toEqual({ ...config, version: 1 });
});

it("源撤销后仍可调整布局和停用，但不能换绑、重新启用或删除后再添加", async () => {
  expect((await call(config)).status).toBe(200);
  setSources(false);
  expect((await call({ ...config, version: 1, layout: 4 })).status).toBe(200);
  const disabled = { ...config.cameras[0], enabled: false };
  expect((await call({ ...config, version: 2, cameras: [disabled] })).status).toBe(200);
  expect((await call({ ...config, version: 3 })).status).toBe(422);
  expect((await call({ ...config, version: 3, cameras: [{ ...disabled, id: "new" }], order: ["new"] })).status).toBe(422);
  expect((await call({ ...config, version: 3, cameras: [], order: [] })).status).toBe(200);
  expect((await call({ ...config, version: 4 })).status).toBe(422);
});

it("轮换访问码后已签发的会话无法再访问配置，私有配置损坏时不暴露路径和内容", async () => {
  setSources(true, "b".repeat(48));
  expect((await call()).status).toBe(401);
  expect((await call(config)).status).toBe(401);
  setSources(true, "broken-secret");
  const failed = await call();
  expect(failed.status).toBe(503);
  const message = await failed.text();
  expect(message).not.toContain(directory);
  expect(message).not.toContain("broken-secret");
  expect(message).not.toContain("camera.test");
});

const offer = { cameraId: "one", quality: "main", sdp: "v=0\r\ns=offer\r\n" };

/** 通过本店播放入口验证机位与会话，外部媒体边界在各用例中由 fetch 桩拦截。 */
function play(input: unknown = offer, headers: Record<string, string> = {}, id: string = shopId): Promise<Response> {
  const request = new Request(`${site}/api/merchant/shops/${id}/monitor/playback`, {
    method: "POST", headers: { "content-type": "application/json", origin: site, cookie, ...headers },
    body: JSON.stringify(input),
  });
  return playback(request, { params: Promise.resolve({ id }) });
}

it("播放前拒绝失效权限、跨店机位和篡改的协商参数，所有失败均不连接网关", async () => {
  const gateway = vi.fn();
  vi.stubGlobal("fetch", gateway);
  expect((await call(config)).status).toBe(200);
  expect((await play(offer, { cookie: "" })).status).toBe(401);
  expect((await play(offer, { origin: "https://outside.test" })).status).toBe(403);
  expect((await play(offer, {}, otherId)).status).toBe(404);
  expect((await play({ ...offer, cameraId: "door" })).status).toBe(404);
  for (const invalid of [
    { ...offer, url: "rtsp://camera.test/private" },
    { ...offer, cameraId: "../back" },
    { ...offer, quality: "unsupported" },
    { ...offer, sdp: "bad-offer" },
    { ...offer, sdp: "v=0" + "a".repeat(65536) },
  ]) {
    expect((await play(invalid)).status).toBe(422);
  }
  vi.stubEnv("DEMO_MERCHANT_OWNER", "outside");
  expect((await play()).status).toBe(404);
  expect(gateway).not.toHaveBeenCalled();
});

it("未配置子码流、停用机位和撤回视频源时均不发起播放协商", async () => {
  const gateway = vi.fn();
  vi.stubGlobal("fetch", gateway);
  const area = { ...config.cameras[0], id: "two", sourceId: "area" };
  expect((await call({ ...config, cameras: [...config.cameras, area], order: ["one", "two"] })).status).toBe(200);
  expect((await play({ ...offer, cameraId: "two", quality: "sub" })).status).toBe(404);
  expect((await call({ ...config, version: 1, cameras: [config.cameras[0], { ...area, enabled: false }],
    order: ["one", "two"] })).status).toBe(200);
  expect((await play({ ...offer, cameraId: "two" })).status).toBe(404);
  setSources(false);
  expect((await play()).status).toBe(404);
  expect(gateway).not.toHaveBeenCalled();
});

it("播放协商仅转发 SDP 至固定网关，禁止重定向和缓存，过滤网关响应头与错误详情", async () => {
  const answer = "v=0\r\ns=answer\r\n";
  const secret = "private-gateway-detail";
  const gateway = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(answer, {
      status: 201, headers: { "Content-Type": "application/sdp", Location: secret },
    }))
    .mockResolvedValueOnce(new Response(secret, { status: 401 }))
    .mockResolvedValueOnce(new Response(secret, { headers: { "Content-Type": "text/html" } }))
    .mockRejectedValueOnce(new Error(secret));
  vi.stubGlobal("fetch", gateway);
  expect((await call(config)).status).toBe(200);
  const ok = await play({ ...offer, quality: "sub" });
  expect(ok.status).toBe(200);
  expect(await ok.json()).toEqual({ sdp: answer });
  expect(ok.headers.get("location")).toBeNull();
  expect(ok.headers.get("cache-control")).toBe("private, no-store");
  const [target, init] = gateway.mock.calls[0];
  expect(String(target)).toBe(`http://127.0.0.1:18889/${shopId}/door/sub/whep`);
  expect(init).toMatchObject({ method: "POST", body: offer.sdp, redirect: "error", cache: "no-store" });
  const headers = new Headers(init?.headers);
  expect(headers.get("content-type")).toBe("application/sdp");
  expect(headers.get("authorization")).toMatch(/^Basic /);
  for (const code of [502, 502, 503]) {
    const failure = await play();
    expect(failure.status).toBe(code);
    const message = await failure.text();
    expect(message).not.toContain(secret);
    expect(message).not.toContain(accessKey);
  }
  expect(gateway).toHaveBeenCalledTimes(4);
});
