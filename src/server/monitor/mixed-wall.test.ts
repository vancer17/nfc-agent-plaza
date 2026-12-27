/** 多店清单、树、保存和合并订阅。仅使用临时库与模拟的本机分析响应。 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GET, PUT } from "@/app/api/merchant/monitor/route";
import { GET as stream } from "@/app/api/merchant/monitor/analytics/stream/route";
import { POST as unlock } from "@/app/api/merchant/monitor-session/route";
import { createShop, withShopDb } from "@/server/shops/store";
import { configSchema, type PrivateMonitorConfig } from "./config";
import { readAnalysisConfig, readMonitorConfig, saveAnalysisConfig, saveMonitorLayout } from "./repository";
import { readMonitorTree, saveMonitorTree } from "./tree";

const origin = "http://site.test", owner = "wall-owner", path = origin + "/api/merchant/monitor";
let root: string, a: string, b: string, foreign: string, cookie: string, auth: PrivateMonitorConfig;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "mixed-wall-"));
  vi.stubEnv("SHOP_DATA_DIR", root);
  vi.stubEnv("DEMO_MERCHANT_OWNER", owner);
  a = createShop(owner, { name: "一店", category: "restaurant" }).merchant.id;
  b = createShop(owner, { name: "二店", category: "restaurant" }).merchant.id;
  foreign = createShop("other", { name: "其他商户", category: "restaurant" }).merchant.id;
  mkdirSync(join(root, "monitor"));
  auth = configSchema.parse({ accessKey: "c".repeat(48), sources: [a, b, foreign].flatMap(shopId =>
    ["1", "2"].map(n => ({
      shopId, cameraId: "cam" + n, id: "src" + n, label: "摄像头", main: "rtsp://private/" + n,
    }))) });
  writeFileSync(join(root, "monitor", "config.json"), JSON.stringify(auth), { mode: 0o600 });
  const response = await unlock(new Request(path + "-session", {
    method: "POST", headers: { origin }, body: JSON.stringify({ accessKey: auth.accessKey }),
  }));
  cookie = response.headers.get("set-cookie")!.split(";")[0];
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

function read() { return GET(new Request(path, { headers: { origin, cookie } })); }
function save(layout: unknown) {
  return PUT(new Request(path, { method: "PUT", headers: { origin, cookie }, body: JSON.stringify(layout) }));
}
function subscribe(ids: string[]) {
  return stream(new Request(path + "/analytics/stream?cameraIds=" + ids.join(","), { headers: { origin, cookie } }));
}

it("只组装可管理门店，按店轮排，重名的设备与自建分组各自独立，保存混合墙不覆盖单店", async () => {
  for (const shop of [a, b]) {
    saveMonitorTree(owner, shop, auth, { version: 0, groups: [{ id: "group", name: "一楼", parentId: null }],
      devices: ["cam1", "cam2"].map(id => ({ id, name: "设备" + id, hidden: false, groupId: "group" })) });
  }
  const original = saveMonitorLayout(owner, a, auth, { version: 0, order: ["cam2", "cam1"], layout: 1 });
  const tree = readMonitorTree(owner, b, auth);
  expect((await GET(new Request(path, { headers: { origin } }))).status).toBe(401);
  const response = await read();
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  const wall = await response.json();
  const order = [b + ":cam1", a + ":cam2", b + ":cam2", a + ":cam1"];
  expect(wall.config).toMatchObject({ version: 0, layout: 4, order });
  expect(wall.tree.groups).toContainEqual({ id: b + ":group", parentId: b, name: "一楼" });
  expect(wall.tree.devices[0]).toMatchObject({ id: b + ":cam1", groupId: b + ":group", number: 1 });
  expect(wall.sources.map((s: { id: string }) => s.id)).toEqual([b + ":src1", b + ":src2", a + ":src1", a + ":src2"]);
  for (const forbidden of [foreign, "其他商户", "rtsp:", auth.accessKey]) expect(JSON.stringify(wall)).not.toContain(forbidden);
  const input = { version: 0, order: order.toReversed(), layout: 2 };
  for (const invalid of [order.slice(1), ["cam1", ...order.slice(1)], [order[1], ...order.slice(1)],
    [foreign + ":cam1", ...order.slice(1)]]) expect((await save({ ...input, order: invalid })).status).toBe(422);
  expect((await save({ ...input, cameras: wall.config.cameras })).status).toBe(422);
  expect((await save(input)).status).toBe(200);
  expect((await save(input)).status).toBe(409);
  expect((await (await read()).json()).config).toMatchObject({ ...input, version: 1 });
  expect(readMonitorConfig(owner, a, auth)).toEqual(original);
  expect(readMonitorTree(owner, b, auth)).toEqual(tree);
  expect(readAnalysisConfig(owner, a, auth)).toEqual({ version: 0, cameras: [] });
});

it("单店不可读时仍能查看其他店，拒绝用部分清单覆盖全店布局", async () => {
  saveMonitorLayout(owner, a, auth, { version: 0, order: ["cam1", "cam2"], layout: 2 });
  withShopDb(db => db.prepare("UPDATE monitor_configs SET payload='broken' WHERE shop=?").run(a));
  const wall = await (await read()).json();
  expect(wall.unavailableShops).toEqual([a]);
  expect(wall.config.order).toEqual([b + ":cam1", b + ":cam2"]);
  expect((await save({ version: 0, layout: 2, order: wall.config.order })).status).toBe(409);
});

it("整墙最多九路，合订阅不向越权或伪造的机位投递请求", async () => {
  const worker = vi.fn();
  vi.stubGlobal("fetch", worker);
  for (const ids of [["cam1"], [a + ":cam1", a + ":cam1"], Array.from({ length: 10 }, (_, i) => a + ":cam" + i)]) {
    expect((await subscribe(ids)).status).toBe(422);
  }
  for (const other of [foreign + ":cam1", a + ":unknown"]) {
    expect((await subscribe([a + ":cam1", other])).status).toBe(404);
  }
  expect(worker).not.toHaveBeenCalled();
});

it("单个 SSE 复用原门店标定，一店阻塞时邻店独立更新，取消时终止所有在途读取", async () => {
  for (const shop of [a, b]) {
    saveAnalysisConfig(owner, shop, auth, { version: 0, cameras: [{
      cameraId: "cam1", sourceId: "src1", enabled: true, quality: "main", revision: 0, fps: 5, zones: [],
    }] });
  }
  let delayed: AbortSignal | undefined;
  const worker = vi.fn<typeof fetch>((input, init) => {
    const url = new URL(String(input));
    expect(url.searchParams.get("cameraIds")).toBe("cam1");
    if (url.searchParams.get("shopId") === a) {
      delayed = init!.signal!;
      return new Promise<Response>((_, reject) => delayed!.addEventListener("abort", () => reject(new Error("cancelled"))));
    }
    return Promise.resolve(Response.json({ items: [{
      cameraId: "cam1", sourceId: "src1", revision: 1, quality: "main", streamEpoch: "a", seq: 1,
      rtpTimestamp: 0, status: "ok", ageMs: 0, boxes: [],
    }] }));
  });
  vi.stubGlobal("fetch", worker);
  const r = await subscribe([a + ":cam1", b + ":cam1"]);
  expect(r.status).toBe(200);
  const reader = r.body!.getReader();
  try {
    const config = new TextDecoder().decode((await reader.read()).value);
    expect(config.match(/event: config/g)).toHaveLength(2);
    expect(config).toContain(a);
    expect(config).toContain(b);
    expect(worker).not.toHaveBeenCalled();
    const message = new TextDecoder().decode((await reader.read()).value);
    expect(message).toContain(b);
    expect(message).not.toContain(a);
    expect(message).toContain('"seq":1');
    expect(worker).toHaveBeenCalledTimes(2);
    expect(delayed?.aborted).toBe(false);
  } finally {
    await reader.cancel();
  }
  expect(delayed?.aborted).toBe(true);
});

it("标定损坏只撤下对应门店，健康店继续收到结果", async () => {
  for (const shop of [a, b]) {
    saveAnalysisConfig(owner, shop, auth, { version: 0, cameras: [{
      cameraId: "cam1", sourceId: "src1", enabled: true, quality: "main", revision: 0, fps: 5, zones: [],
    }] });
  }
  withShopDb(db => db.prepare("UPDATE monitor_analytics SET payload='broken' WHERE shop=?").run(a));
  const worker = vi.fn(async () => Response.json({ items: [] }));
  vi.stubGlobal("fetch", worker);
  const r = await subscribe([a + ":cam1", b + ":cam1"]);
  expect(r.status).toBe(200);
  const reader = r.body!.getReader();
  const frame = async () => new TextDecoder().decode((await reader.read()).value);
  try {
    const first = await frame();
    expect(first).toContain('event: unavailable\ndata: {"shopId":"' + a + '"}');
    expect(first).toContain('event: config\ndata: {"shopId":"' + b + '"');
    expect(await frame()).toContain('"shopId":"' + b + '"');
    expect(worker).toHaveBeenCalledOnce();
  } finally {
    await reader.cancel();
  }
});

it("订阅后单店被撤权，丢弃在途快照并继续服务同一连接的其他店", async () => {
  for (const shop of [a, b]) {
    saveAnalysisConfig(owner, shop, auth, { version: 0, cameras: [{
      cameraId: "cam1", sourceId: "src1", enabled: true, quality: "main", revision: 0, fps: 5, zones: [],
    }] });
  }
  vi.stubGlobal("fetch", vi.fn<typeof fetch>(async input => {
    const shop = new URL(String(input)).searchParams.get("shopId");
    if (shop === a) withShopDb(db => db.prepare("UPDATE shops SET owner='other' WHERE id=?").run(a));
    return Response.json({ items: [{
      cameraId: "cam1", sourceId: "src1", revision: 1, quality: "main", streamEpoch: "a", seq: 1,
      rtpTimestamp: 0, status: "ok", ageMs: 0, boxes: [],
    }] });
  }));
  const reader = (await subscribe([a + ":cam1", b + ":cam1"])).body!.getReader();
  const frame = async () => new TextDecoder().decode((await reader.read()).value);
  try {
    expect(await frame()).toContain("event: config");
    const frames = [await frame(), await frame()];
    expect(frames.find(f => f.includes(a))).toBe('event: unavailable\ndata: {"shopId":"' + a + '"}\n\n');
    expect(frames.find(f => f.includes(b))).toContain('"seq":1');
    expect((await (await read()).json()).config.order).toEqual([b + ":cam1", b + ":cam2"]);
  } finally { await reader.cancel(); }
});
