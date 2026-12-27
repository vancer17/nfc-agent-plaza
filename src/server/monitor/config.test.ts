// @vitest-environment node
/** 监控配置接口集成测试。使用临时门店库、私有机位列表和真实经营会话，不连接外部设备。 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { loginFixture, revokeFixture } from "./session-fixture";
import { GET, PUT } from "@/app/api/merchant/shops/[id]/monitor/route";
import { DELETE as stop, POST as playback } from "@/app/api/merchant/shops/[id]/monitor/playback/route";
import type { MonitorLayoutInput } from "@/domain/monitor";
import { createShop } from "@/server/shops/store";
import { configSchema } from "./config";
import { checkMonitorPlayback, revokeMonitorPlayback } from "./playback";
import { POST as legacyLogin } from "@/app/api/merchant/monitor-session/route";

const owner = "monitor-owner";
const site = "http://site.test";
const accessKey = "a".repeat(48);
const layout: MonitorLayoutInput = { version: 0, layout: 2, order: ["area", "one"] };
const door = { id: "one", name: "摄像头 01", group: "默认分组", sourceId: "door", enabled: true };
const area = { id: "area", name: "摄像头 02", group: "默认分组", sourceId: "area", enabled: true };
let directory: string;
let shopId: string;
let otherId: string;
let cookie: string;

/** 用测试地址模拟源的登记与撤销，保留另一个门店的机位以检查跨店隔离。 */
function setSources(includeDoor: boolean, key: string = accessKey, areaEnabled = true): void {
  const sources = [
    { id: "back", label: "其他门店", shopId: otherId, main: "rtsp://camera.test/back" },
    { id: "area", label: "店内", shopId, enabled: areaEnabled, main: "rtsp://camera.test/area" },
  ];
  const entry = { id: "door", cameraId: "one", group: "前场", label: "入口", shopId, main: "rtsp://camera.test/door", sub: "rtsp://camera.test/low" };
  writeFileSync(join(directory, "monitor", "config.json"),
    JSON.stringify({ accessKey: key, sources: includeDoor ? [entry, ...sources] : sources }), { mode: 0o600 });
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

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "shop-monitor-api-"));
  vi.stubEnv("SHOP_DATA_DIR", directory);
  shopId = createShop(owner, { name: "一店", category: "restaurant" }).merchant.id;
  otherId = createShop(owner, { name: "二店", category: "restaurant" }).merchant.id;
  mkdirSync(join(directory, "monitor"), { mode: 0o700 });
  setSources(true);
  cookie = loginFixture(owner).cookie;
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
    { id: "door", label: "摄像头 01", hasSub: true },
    { id: "area", label: "摄像头 02", hasSub: false },
  ]));
  expect(payload.sources).toHaveLength(2);
  expect(JSON.stringify(payload)).not.toContain(accessKey);
  expect(JSON.stringify(payload)).not.toContain("rtsp://");
  for (const body of [undefined, layout]) {
    const unauthorized = await call(body, { cookie: "" });
    expect(unauthorized.status).toBe(401);
    expect(unauthorized.headers.get("Cache-Control")).toBe("private, no-store");
    expect((await call(body, { origin: "https://outside.test" })).status).toBe(403);
  }
  const original = cookie;
  cookie = loginFixture("another-owner").cookie;
  expect((await call()).status).toBe(404);
  expect((await call(layout)).status).toBe(404);
  cookie = original;
  expect((await (await call()).json()).config).toEqual({
    version: 0, layout: 2, order: ["one", "area"], cameras: [door, area],
  });
});

it("禁止写入机位和其他门店的顺序，布局保存使用独立的并发版本", async () => {
  for (const invalid of [
    { ...layout, cameras: [door, area] },
    { ...layout, sources: [{ main: "rtsp://camera.test/private" }] },
    { ...layout, order: ["one", "back"] },
    { ...layout, order: ["one", "one"] },
    { ...layout, order: ["one"] },
    { ...layout, layout: 7 },
  ]) {
    const response = await call(invalid);
    expect(response.status).toBe(422);
    expect(await response.text()).not.toContain("camera.test");
  }
  const saved = await call(layout);
  expect(saved.status).toBe(200);
  expect(saved.headers.get("Cache-Control")).toBe("private, no-store");
  const result = { ...layout, version: 1, cameras: [door, area] };
  expect((await saved.json()).config).toEqual(result);
  expect((await call(layout)).status).toBe(409);
  expect((await (await call()).json()).config).toEqual(result);
});

it("清单增减自动反映到画面，撤销后拒绝写入旧顺序且不接受重新绑定", async () => {
  expect((await call(layout)).status).toBe(200);
  setSources(false);
  expect((await (await call()).json()).config).toEqual({ version: 1, order: ["area"], layout: 2, cameras: [area] });
  expect((await call({ ...layout, version: 1 })).status).toBe(422);
  expect((await call({ ...layout, version: 1, cameras: [door, area] })).status).toBe(422);
  expect((await call({ version: 1, order: ["area"], layout: 1 })).status).toBe(200);
  setSources(true);
  expect((await (await call()).json()).config).toEqual({ ...layout, version: 2, cameras: [door, area] });
});

it("清单禁止同店来源或解析后的机位编号冲突，限制展示字段和每店容量", () => {
  const source = { id: "door", label: "入口", shopId, main: "rtsp://camera.test/door" };
  for (const extra of [
    { cameraId: "other" },
    { id: "other", cameraId: "door" },
    { id: "other", group: "rtsp://camera.test" },
    { id: "other", enabled: "false" },
    { id: "other", cameraId: "../invalid" },
  ]) {
    expect(configSchema.safeParse({ accessKey, sources: [source, { ...source, ...extra }] }).success).toBe(false);
  }
  const sources = Array.from({ length: 64 }, /** 互不重复的测试来源。 */ (_, i) => ({ ...source, id: String(i) }));
  expect(configSchema.safeParse({ accessKey, sources: [...sources, source] }).success).toBe(false);
  expect(configSchema.safeParse({ accessKey, sources: [...sources, { ...sources[0], shopId: otherId }] }).success).toBe(true);
});

it("设备密钥轮换不影响经营会话，私有配置损坏时不暴露路径和内容", async () => {
  setSources(true, "b".repeat(48));
  expect((await call()).status).toBe(200);
  expect((await call(layout)).status).toBe(200);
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
  cookie = loginFixture("outside").cookie;
  expect((await play()).status).toBe(404);
  expect(gateway).not.toHaveBeenCalled();
});

it("未配置子码流、停用机位和撤回视频源时均不发起播放协商", async () => {
  const gateway = vi.fn();
  vi.stubGlobal("fetch", gateway);
  expect((await play({ ...offer, cameraId: "area", quality: "sub" })).status).toBe(404);
  setSources(true, accessKey, false);
  expect((await play({ ...offer, cameraId: "area" })).status).toBe(404);
  setSources(false);
  expect((await play()).status).toBe(404);
  expect(gateway).not.toHaveBeenCalled();
});

it("播放协商仅转发 SDP 至固定网关，禁止重定向和缓存，过滤网关响应头与错误详情", async () => {
  const answer = "v=0\r\ns=answer\r\n";
  const secret = "private-gateway-detail";
  const resource = `/${shopId}/door/sub/whep/cb5f2668-96cd-42b1-b998-f3adb2eedbe7`;
  const gateway = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(answer, {
      status: 201, headers: { "Content-Type": "application/sdp", Location: resource },
    }))
    .mockResolvedValueOnce(new Response(secret, { status: 401 }))
    .mockResolvedValueOnce(new Response(secret, { headers: { "Content-Type": "text/html" } }))
    .mockRejectedValueOnce(new Error(secret));
  vi.stubGlobal("fetch", gateway);
  const ok = await play({ ...offer, quality: "sub" });
  expect(ok.status).toBe(200);
  const result = await ok.json();
  expect(result).toEqual({ sdp: answer, playbackId: expect.any(String) });
  expect(resource).not.toContain(result.playbackId);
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

it("旧入口停用，旧监控 Cookie 无法登录，匿名请求不能探知设备配置", async () => {
  const retired = legacyLogin();
  expect(retired.status).toBe(410);
  expect(retired.headers.get("set-cookie")).toBeNull();
  setSources(true, "broken-secret");
  expect((await call(undefined, { cookie: "plaza_monitor=" + accessKey })).status).toBe(401);
  expect((await call()).status).toBe(503);
});

it("工作台使用网关的运行时清单路径，不读取门店库目录里过时的配置", async () => {
  const override = join(directory, "override.json");
  writeFileSync(override, JSON.stringify({ accessKey, sources: [] }), { mode: 0o600 });
  vi.stubEnv("PLAZA_MONITOR_CONFIG", override);
  expect((await (await call()).json()).config.cameras).toEqual([]);
});

const remoteId = "cb5f2668-96cd-42b1-b998-f3adb2eedbe7";
function answer(location = `/${shopId}/door/main/whep/${remoteId}`) {
  return new Response("v=0\r\ns=answer\r\n", {
    status: 201, headers: { "Content-Type": "application/sdp", Location: location },
  });
}

it("拒绝无关门店、外部地址和不完整 WHEP 资源，失败时不交付 SDP", async () => {
  const gateway = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", gateway);
  for (const path of [
    `/${otherId}/door/main/whep/${remoteId}`,
    `https://external.test/${shopId}/door/main/whep/${remoteId}`,
    `/${shopId}/door/main/whep/..`, "",
  ]) {
    gateway.mockResolvedValueOnce(answer(path));
    const r = await play();
    expect(r.status).toBe(502);
    expect(await r.text()).not.toContain(remoteId);
  }
  expect(gateway).toHaveBeenCalledTimes(4);
});

it("只有本次登录可释放自己的播放资源，浏览器不能决定网关地址", async () => {
  const gateway = vi.fn<typeof fetch>().mockResolvedValueOnce(answer()).mockResolvedValueOnce(new Response());
  vi.stubGlobal("fetch", gateway);
  const { playbackId } = await (await play()).json();
  async function close(auth: string, id: string, body: object = { playbackId }) {
    return stop(new Request(`${site}/api/merchant/shops/${id}/monitor/playback`, {
      method: "DELETE", headers: { origin: site, cookie: auth }, body: JSON.stringify(body),
    }), { params: Promise.resolve({ id }) });
  }
  expect((await close("", shopId)).status).toBe(401);
  expect((await close(cookie, shopId, { playbackId, resource: "/other" })).status).toBe(422);
  expect((await close(loginFixture(owner).cookie, shopId)).status).toBe(204);
  expect((await close(cookie, otherId)).status).toBe(204);
  expect(gateway).toHaveBeenCalledOnce();
  expect((await close(cookie, shopId)).status).toBe(204);
  expect(gateway).toHaveBeenLastCalledWith(`http://127.0.0.1:18889/${shopId}/door/main/whep/${remoteId}`,
    expect.objectContaining({ method: "DELETE", redirect: "error" }));
  await close(cookie, shopId);
  expect(gateway).toHaveBeenCalledTimes(2);
});

it("网关响应前撤权时回收待交付的连接，不能拿到 SDP", async () => {
  const gateway = vi.fn<typeof fetch>().mockImplementationOnce(async () => {
    revokeFixture(cookie);
    return answer();
  }).mockResolvedValueOnce(new Response());
  vi.stubGlobal("fetch", gateway);
  const result = await play();
  expect(result.status).toBe(401);
  expect(await result.text()).not.toContain("sdp");
  expect(gateway.mock.lastCall?.[1]?.method).toBe("DELETE");
});

it("注销立即终止推流，断线期间失败的回收由后台任务重试", async () => {
  const gateway = vi.fn<typeof fetch>().mockResolvedValueOnce(answer())
    .mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(new Response(null, { status: 404 }));
  vi.stubGlobal("fetch", gateway);
  const session = loginFixture(owner);
  expect((await play(offer, { cookie: session.cookie })).status).toBe(200);
  revokeFixture(session.cookie);
  await revokeMonitorPlayback(session.sessionId);
  expect(gateway.mock.lastCall?.[1]?.method).toBe("DELETE");
  await checkMonitorPlayback();
  await checkMonitorPlayback();
  expect(gateway).toHaveBeenCalledTimes(3);
});

it.each(["session", "camera"])("后台检测到 %s 失效后回收已播放资源，不依赖浏览器继续请求", async reason => {
  const gateway = vi.fn<typeof fetch>().mockResolvedValueOnce(answer()).mockResolvedValueOnce(new Response());
  vi.stubGlobal("fetch", gateway);
  expect((await play()).status).toBe(200);
  await checkMonitorPlayback();
  expect(gateway).toHaveBeenCalledOnce();
  if (reason === "session") revokeFixture(cookie);
  else setSources(false);
  await checkMonitorPlayback();
  expect(gateway.mock.lastCall?.[1]?.method).toBe("DELETE");
  await checkMonitorPlayback();
  expect(gateway).toHaveBeenCalledTimes(2);
});
