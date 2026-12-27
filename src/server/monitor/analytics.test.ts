/** 单店客流配置、匿名快照与撤权集成测试。只替换外部 Python 网络边界，保留真实私有源和 SQLite。 */
import { createHmac } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DELETE as logout, POST as unlock } from "@/app/api/merchant/monitor-session/route";
import { GET, PUT } from "@/app/api/merchant/shops/[id]/monitor/analytics/config/route";
import { GET as snapshot } from "@/app/api/merchant/shops/[id]/monitor/analytics/snapshot/route";
import { GET as stream } from "@/app/api/merchant/shops/[id]/monitor/analytics/stream/route";
import type { AnalysisConfig, AnalysisItem, AnalysisRule } from "@/domain/monitor-analytics";
import { createShop, withShopDb } from "@/server/shops/store";
import { readPrivateConfig } from "./config";
import { saveMonitorLayout } from "./repository";

const owner = "analytics-owner", site = "http://site.test", key = "b".repeat(48);
const camera = { id: "cam1", name: "入口", sourceId: "door", enabled: true, group: "门厅" };
const rule: AnalysisRule = {
  cameraId: camera.id, sourceId: camera.sourceId, enabled: true, quality: "main", revision: 0, fps: 5,
  zones: [{ key: "A", label: "前场", polygon: [[0, 0], [1, 0], [0, 1]] }],
  door: {
    line: [[0, .5], [1, .5]],
    inside: [[0, 0], [1, 0], [1, .4], [0, .4]],
    outside: [[0, .6], [1, .6], [1, 1], [0, 1]],
  },
};
const plan: AnalysisConfig = { version: 0, cameras: [rule] };
const item: AnalysisItem = {
  cameraId: "cam1", sourceId: "door", revision: 1, quality: "main", streamEpoch: "first", seq: 1,
  rtpTimestamp: 270000, status: "ok", ageMs: 5,
  boxes: [{ trackId: 7, xyxy: [.1, .2, .3, .4], score: .7 }],
  summary: { current: 1, entries: 4, exits: 3, zones: [{ key: "A", current: 1, entries: 2, visits: 1, dwellSeconds: 3 }] },
  heat: { width: 34, height: 20, validSeconds: 6, dwell: Array(680).fill(1), passages: Array(680).fill(0) },
};
let root: string, shopId: string, otherShop: string, cookie: string;

/** 模拟管理员更换来源或访问码。 */
function register(address = "rtsp://cam.test/original", accessKey = key, enabled = true, cameraId = camera.id): void {
  writeFileSync(join(root, "monitor", "config.json"), JSON.stringify({ accessKey, sources: [
    { shopId, id: "door", cameraId, enabled, label: "前门", main: address },
    { shopId, id: "area", cameraId: "cam2", label: "店内", main: "rtsp://cam.test/area", sub: "rtsp://cam.test/area-sub" },
    { shopId: otherShop, id: "other", label: "另一家店", main: "rtsp://cam.test/other" },
  ] }), { mode: 0o600 });
}

/** 构造同源请求供 Next 路由使用。 */
function call(path = "config", body?: unknown, options: { shop?: string; auth?: string; origin?: string; signal?: AbortSignal } = {}): Promise<Response> {
  const id = options.shop ?? shopId;
  const request = new Request(site + "/api/merchant/shops/" + id + "/monitor/analytics/" + path, {
    method: body ? "PUT" : "GET", body: JSON.stringify(body), signal: options.signal,
    headers: { origin: options.origin ?? site, cookie: options.auth ?? cookie, "content-type": "application/json" },
  });
  const handler = path.startsWith("stream") ? stream : path.startsWith("snapshot") ? snapshot : body ? PUT : GET;
  return handler(request, { params: Promise.resolve({ id }) });
}

/** 提交一份已确认的机位标定。 */
async function save(input = plan): Promise<AnalysisConfig> {
  const response = await call("config", input);
  expect(response.status).toBe(200);
  return response.json();
}

beforeEach(/** 每个场景使用相互隔离的真实门店和会话。 */ async () => {
  root = mkdtempSync(join(tmpdir(), "monitor-analytics-"));
  vi.stubEnv("SHOP_DATA_DIR", root);
  vi.stubEnv("DEMO_MERCHANT_OWNER", owner);
  shopId = createShop(owner, { name: "一店", category: "restaurant" }).merchant.id;
  otherShop = createShop(owner, { name: "二店", category: "restaurant" }).merchant.id;
  mkdirSync(join(root, "monitor"), { mode: 0o700 });
  register();
  const response = await unlock(new Request(site + "/api/merchant/monitor-session", {
    method: "POST", headers: { origin: site }, body: JSON.stringify({ accessKey: key }),
  }));
  cookie = response.headers.get("set-cookie")?.split(";")[0] ?? "";
});

afterEach(/** 清除测试临时资源。 */ () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

it("三类请求均核验会话、来源和归属，无权时不触达本机分析端", async () => {
  const worker = vi.fn();
  vi.stubGlobal("fetch", worker);
  for (const path of ["config", "snapshot?cameraIds=cam1", "stream?cameraIds=cam1"]) {
    expect((await call(path, undefined, { auth: "" })).status).toBe(401);
    expect((await call(path, undefined, { origin: "https://outside.test" })).status).toBe(403);
    expect((await call(path, undefined, { shop: "missing" })).status).toBe(404);
  }
  for (const ids of ["", "a,a", "../bad", "1,2,3,4,5,6,7,8,9,10"]) {
    expect((await call("stream?cameraIds=" + ids)).status).toBe(422);
  }
  expect((await call("config", plan, { auth: "" })).status).toBe(401);
  expect(worker).not.toHaveBeenCalled();
});

it("拒绝非法几何、同侧确认区、越界坐标、伪造修订与来源", async () => {
  for (const invalid of [
    { sourceId: "other" }, { quality: "sub" }, { url: "rtsp://secret" },
    { door: { ...rule.door, outside: rule.door?.inside } }, { door: { ...rule.door, line: [[0, 0], [0, 0]] } },
    { zones: [rule.zones[0], rule.zones[0]] },
    ...[[[0, 0], [0, 1], [1, 0], [.8, 1]], [[0, 0], [1.1, 0], [1, .5]], [[0, 0], [.5, 0], [1, 0]]].map(
      /** 自交、越界与退化三种输入。 */ polygon => ({ zones: [{ ...rule.zones[0], polygon }] }),
    ),
  ]) {
    expect((await call("config", { version: 0, cameras: [{ ...rule, ...invalid }] })).status).toBe(422);
  }
  expect((await call("config", { version: 0, cameras: [{ ...rule, revision: 7 }] })).status).toBe(409);
  expect(await (await call()).json()).toEqual({ version: 0, cameras: [] });
});

it("无需布局即可标定，调整分屏和停用其他机位后，原有标定修订保持不变", async () => {
  const first = await save();
  expect(first.cameras[0].revision).toBe(1);
  expect((await call("config", plan)).status).toBe(409);
  expect(await (await call("config", undefined, { shop: otherShop })).json()).toEqual({ version: 0, cameras: [] });
  saveMonitorLayout(owner, shopId, await readPrivateConfig(), { version: 0, order: ["cam1", "cam2"], layout: 1 });
  const second = await save({ version: 1, cameras: [...first.cameras, { ...rule, cameraId: "cam2", sourceId: "area", quality: "sub" }] });
  expect(second.cameras.map(/** 未改机位不分配新修订。 */ c => c.revision)).toEqual([1, 2]);
  register(undefined, key, false);
  const filtered = await (await call()).json();
  expect(filtered).toEqual({ version: 2, cameras: [second.cameras[1]] });
  expect((await call("config", second)).status).toBe(422);
  const updated = await save({ version: 2, cameras: [{ ...second.cameras[1], fps: 3 }] });
  register();
  const restored: AnalysisConfig = await (await call()).json();
  expect(restored.version).toBe(3);
  expect(restored.cameras).toHaveLength(2);
  expect(restored.cameras).toEqual(expect.arrayContaining([second.cameras[0], updated.cameras[0]]));
  register(undefined, key, true, "replacement");
  expect(await (await call()).json()).toEqual(updated);
  expect((await call("config", restored)).status).toBe(422);
});

it("原地更换 RTSP 地址后旧标定自动失效，需重新确认，客户端不收到指纹和媒体地址", async () => {
  const original = await save();
  const hash = createHmac("sha256", key).update("rtsp://cam.test/original").digest("hex");
  const data = withShopDb(/** 验证 Python 只读端实际使用的表。 */ db =>
    db.prepare("SELECT payload,bindings FROM monitor_analytics WHERE shop=? AND owner=?").get(shopId, owner));
  expect(JSON.parse(String(data?.bindings))).toEqual({ cam1: hash });
  expect(JSON.parse(String(data?.payload))).toEqual(original);
  expect(JSON.stringify(data)).not.toContain("rtsp://");
  expect(JSON.stringify(original)).not.toContain(hash);
  register("rtsp://cam.test/change");
  expect(await (await call()).json()).toEqual({ version: 1, cameras: [] });
  expect((await call("config", original)).status).toBe(409);
  expect((await save({ ...plan, version: 1 })).cameras[0].revision).toBe(2);
});

it("仅向固定地址请求本店已启用的机位，拒绝旧修订、旧来源和越界观测", async () => {
  await save();
  const fetcher = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", fetcher);
  fetcher.mockResolvedValueOnce(Response.json({ items: [item, { ...item, cameraId: "other" }] }));
  const response = await call("snapshot?cameraIds=other,cam1");
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(await response.json()).toMatchObject({ items: [{ ...item, ageMs: expect.any(Number) }] });
  const [path, init] = fetcher.mock.calls[0];
  expect(String(path)).toBe("http://127.0.0.1:18555/snapshot?shopId=" + shopId + "&cameraIds=cam1");
  expect(init?.redirect).toBe("error");
  expect(new Headers(init?.headers).get("Authorization")).toBe(
    "Bearer " + createHmac("sha256", key).update("monitor/analytics/snapshot").digest("hex"),
  );
  for (const changed of [{ sourceId: "other" }, { revision: 2 }, { quality: "sub" }, { rtpTimestamp: -1 }, { raw: "private" }]) {
    fetcher.mockResolvedValueOnce(Response.json({ items: [{ ...item, ...changed }] }));
    expect(await (await call("snapshot?cameraIds=cam1")).json()).toEqual({ items: [] });
  }
  fetcher.mockResolvedValueOnce(Response.json({ items: [{ ...item, ageMs: 1000 }] }));
  expect(await (await call("snapshot?cameraIds=cam1")).json()).toMatchObject({ items: [{ status: "stale", boxes: [] }] });
});

it("新旧分析服务均只向浏览器发送参与计数的框，弱观测、空场与缺测分开处理", async () => {
  await save();
  const fetcher = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", fetcher);
  const strong = item.boxes[0], weak = { ...strong, trackId: 81, score: .3 };
  const marked = [{ ...weak, counted: false }, { ...strong, counted: true }];
  async function check(boxes: unknown[], current: number | null) {
    const summary = current === null ? undefined : { ...item.summary, current };
    fetcher.mockResolvedValueOnce(Response.json({ items: [{ ...item, boxes, summary }] }));
    return (await (await call("snapshot?cameraIds=cam1")).json()).items;
  }
  for (const input of [marked, [weak, strong]]) {
    const [result] = await check(input, 1);
    expect(result.boxes).toEqual([strong]);
    expect(result.summary).toEqual(item.summary);
    expect((await check(input.slice(0, 1), 0))[0]).toMatchObject({ boxes: [], summary: { current: 0 } });
    const [unknown] = await check(input, null);
    expect(unknown.boxes).toEqual([]);
    expect(unknown.summary).toBeUndefined();
  }
  expect(await check(marked, 2)).toEqual([]);
  expect(await check([strong, strong], 2)).toEqual([]);
  expect(await check([strong, marked[0]], 1)).toEqual([]);
});

it("只有显式订阅状态的客户端收到续显原因，遮挡保持计数优先于未入选的弱实测", async () => {
  await save();
  const fetcher = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", fetcher);
  const held = { ...item.boxes[0], score: 0 };
  const weak = { ...held, trackId: 2, score: .38 };
  const boxes = [
    { ...held, state: "held", counted: true },
    { ...weak, state: "weak", counted: true },
    { ...weak, trackId: 3, score: .45, counted: false },
  ];
  const summary = { ...item.summary, current: 2 };
  fetcher.mockImplementation(async () => Response.json({ items: [{ ...item, boxes, summary }] }));
  const path = "snapshot?cameraIds=cam1";
  expect((await (await call(path)).json()).items[0].boxes).toEqual([held, weak]);
  expect((await (await call(path + "&states=1")).json()).items[0].boxes).toEqual([
    { ...held, state: "held" }, { ...weak, state: "weak" },
  ]);
  expect((await call(path + "&states=1&states=1")).status).toBe(422);
  expect((await call(path + "&states=0")).status).toBe(422);
  Object.assign(boxes[2], { state: "held" });
  expect((await (await call(path + "&states=1")).json()).items).toEqual([]);
});

it("坏机位和重复结果仅撤下各自的观测，非法或超量响应整体拒绝", async () => {
  await save({ version: 0, cameras: [rule, { ...rule, cameraId: "cam2", sourceId: "area" }] });
  const healthy = { ...item, cameraId: "cam2", sourceId: "area" };
  const invalid = { ...item, heat: { ...item.heat, passages: [] } };
  const fetcher = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", fetcher);
  const path = "snapshot?cameraIds=cam1,cam2";
  for (const bad of [[invalid, null], [item, item], [invalid, item], [item, { cameraId: "cam1" }]]) {
    fetcher.mockResolvedValueOnce(Response.json({ items: [...bad, healthy] }));
    expect(await (await call(path)).json()).toMatchObject({ items: [{ cameraId: "cam2", boxes: item.boxes }] });
  }
  for (const malformed of [{ items: [healthy], extra: true }, { items: [...Array(9).fill(null), healthy] }]) {
    fetcher.mockResolvedValueOnce(Response.json(malformed));
    expect(await (await call(path)).json()).toEqual({ items: [] });
  }
});

/** 按一次服务端推送解码 UTF-8 SSE 数据。 */
async function readFrame(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<string> {
  const next = await reader.read();
  expect(next.done).toBe(false);
  return new TextDecoder().decode(next.value);
}

it("SSE 首发配置，合并重复帧，服务不可用时清框，轮换密钥终止订阅", async () => {
  await save();
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ items: [item] }))
    .mockResolvedValueOnce(Response.json({ items: [{ ...item, ageMs: 110 }] }))
    .mockRejectedValue(new Error("不应泄露的服务详情"));
  vi.stubGlobal("fetch", fetcher);
  const response = await call("stream?cameraIds=cam1");
  expect(response.headers.get("content-type")).toContain("text/event-stream");
  const reader = response.body!.getReader();
  try {
    expect(await readFrame(reader)).toContain("event: config");
    expect(await readFrame(reader)).toContain('"trackId":7');
    expect(await readFrame(reader)).toBe('data: {"items":[]}\n\n');
    expect(fetcher).toHaveBeenCalledTimes(3);
    register("rtsp://cam.test/original", "c".repeat(48));
    expect(await readFrame(reader)).toContain("event: revoked");
    expect((await reader.read()).done).toBe(true);
    expect((await readPrivateConfig()).sources[0].enabled).toBe(true);
  } finally { await reader.cancel(); }
});

it("锁定使已建立的分析流及旧 Cookie 同时失效，不会撤销其他独立登录", async () => {
  await save();
  const second = await unlock(new Request(site + "/api/merchant/monitor-session", {
    method: "POST", headers: { origin: site }, body: JSON.stringify({ accessKey: key }),
  }));
  const another = second.headers.get("set-cookie")?.split(";")[0] ?? "";
  const fakeOld = "plaza_monitor=" + (Date.now() + 100000) + "." + key.padEnd(64, "0");
  expect((await call("config", undefined, { auth: fakeOld })).status).toBe(401);
  vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockImplementation(
    /** 模拟持续回传相同实测帧。 */ async () => Response.json({ items: [item] })));
  const reader = (await call("stream?cameraIds=cam1")).body!.getReader();
  try {
    await readFrame(reader);
    expect(await readFrame(reader)).toContain('"trackId":7');
    const locked = await logout(new Request(site + "/api/merchant/monitor-session", {
      method: "DELETE", headers: { cookie, origin: site },
    }));
    expect(locked.status).toBe(200);
    expect(await readFrame(reader)).toContain("event: revoked");
    expect((await call()).status).toBe(401);
    expect((await call("config", undefined, { auth: another })).status).toBe(200);
  } finally { await reader.cancel(); }
});

it("检测返回前停用机位，长连接先撤销规则且不交付在途旧框", async () => {
  await save();
  const fetcher = vi.fn<typeof fetch>().mockImplementationOnce(/** 模拟边缘服务停用正在分析的机位。 */ async () => {
    register(undefined, key, false);
    return Response.json({ items: [item] });
  });
  vi.stubGlobal("fetch", fetcher);
  const reader = (await call("stream?cameraIds=cam1")).body!.getReader();
  try {
    expect(await readFrame(reader)).toContain('"cameraId":"cam1"');
    expect(fetcher).not.toHaveBeenCalled();
    expect(await readFrame(reader)).toBe('event: config\ndata: {"version":1,"cameras":[]}\n\ndata: {"items":[]}\n\n');
    expect(await (await call("snapshot?cameraIds=cam1")).json()).toEqual({ items: [] });
    expect(fetcher).toHaveBeenCalledOnce();
  } finally { await reader.cancel(); }
});

it("关闭页面取消在途快照，不停止分析任务或重写规则", async () => {
  const saved = await save();
  const started = Promise.withResolvers<AbortSignal>();
  vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockImplementation(
    /** 外部请求一直等待，直到真实订阅被取消。 */ (_url, init) => new Promise<Response>(
      /** 暴露底层取消信号以便验证。 */ (_resolve, reject) => {
        const signal = init!.signal!;
        started.resolve(signal);
        signal.addEventListener("abort", /** 与 fetch 一致，在被中止时拒绝请求。 */ () => reject(signal.reason));
      },
    ),
  ));
  const reader = (await call("stream?cameraIds=cam1")).body!.getReader();
  await readFrame(reader);
  const pending = reader.read();
  const signal = await started.promise;
  expect(signal.aborted).toBe(false);
  await reader.cancel();
  expect(signal.aborted).toBe(true);
  expect((await pending).done).toBe(true);
  expect(await (await call()).json()).toEqual(saved);
});

it("按请求区分旧快照和逐人停留，兼容没有明细的引擎，过期时撤下逐人数据", async () => {
  await save();
  const before = item.summary!.zones[0];
  const person = { trackId: 7, seconds: 4.2, estimatedSeconds: .33, partial: true };
  const extended = { ...before, scheme: 2, estimatedSeconds: .5, active: [person],
    legacy: { entries: 20, visits: 15, dwellSeconds: 340 } };
  const fetcher = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", fetcher);
  async function read(zone: unknown, suffix: string, ageMs = 5) {
    const summary = { ...item.summary, zones: [zone] };
    fetcher.mockResolvedValueOnce(Response.json({ items: [{ ...item, ageMs, summary }] }));
    return (await (await call("snapshot?cameraIds=cam1" + suffix)).json()).items;
  }
  for (const suffix of ["", "&states=1", "&visits=1", "&states=1&visits=1"]) {
    expect((await read(before, suffix))[0].summary.zones).toEqual([before]);
    expect((await read(extended, suffix))[0].summary.zones).toEqual([suffix.includes("visits") ? extended : before]);
  }
  const [stale] = await read(extended, "&visits=1", 1000);
  expect(stale.status).toBe("stale");
  expect(stale.summary.zones).toEqual([before]);
  for (const suffix of ["&visits=0", "&visits=1&visits=1", "&states=2&visits=1"]) {
    expect((await call("snapshot?cameraIds=cam1" + suffix)).status).toBe(422);
  }
  for (const bad of [
    { scheme: 3 }, { current: 0 }, { active: [person, person] }, { estimatedSeconds: 4 },
    { active: [{ ...person, trackId: 8 }] }, { active: [{ ...person, seconds: .2 }] },
    { active: [{ ...person, partial: undefined }] }, { legacy: { ...extended.legacy, raw: "private" } },
  ]) expect(await read({ ...extended, ...bad }, "&states=1&visits=1")).toEqual([]);

  fetcher.mockResolvedValueOnce(Response.json({ items: [{ ...item, summary: { ...item.summary, zones: [extended] } }] }));
  const reader = (await call("stream?cameraIds=cam1&states=1&visits=1")).body!.getReader();
  try {
    expect(await readFrame(reader)).toContain("event: config");
    expect(await readFrame(reader)).toContain('"active":[{"trackId":7');
  } finally { await reader.cancel(); }
});

it("单独协商区域占用指标和今日热力，老页面、缺测与旧引擎均无伪造指标", async () => {
  await save();
  const old = item.summary!.zones[0];
  const visits = { ...old, scheme: 2, estimatedSeconds: 0, active: [
    { trackId: 7, seconds: 3, estimatedSeconds: 0, partial: true },
  ] };
  const occupancy = { current: 0, uncertain: 1, p95: 2, personSeconds: 2, occupiedSeconds: 1,
    emptySeconds: 8, validSeconds: 9, unknownSeconds: 1, elapsedSeconds: 1800 };
  const dayHeat = { width: 34, height: 20, dwell: Array(680).fill(1), validSeconds: 120 };
  const fetcher = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", fetcher);
  function worker(stats: unknown, heat = dayHeat, ageMs = 5) {
    return { ...item, ageMs, dayHeat: heat, summary: { ...item.summary, zones: [{ ...visits, occupancy: stats }] } };
  }
  async function read(suffix: string, data: unknown = worker(occupancy)): Promise<AnalysisItem | undefined> {
    fetcher.mockResolvedValueOnce(Response.json({ items: [data] }));
    return (await (await call("snapshot?cameraIds=cam1" + suffix)).json()).items[0];
  }
  const daily = "&states=1&occupancy=1";
  const result = await read(daily);
  expect(result?.summary?.zones).toEqual([{ ...old, occupancy }]);
  expect(result?.dayHeat).toEqual(dayHeat);
  expect((await read(daily + "&visits=1"))?.summary?.zones).toEqual([{ ...visits, occupancy }]);
  for (const suffix of ["", "&states=1", "&states=1&visits=1"]) {
    const result = await read(suffix);
    expect(result?.summary?.zones).toEqual([suffix.includes("visits") ? visits : old]);
    expect(result).not.toHaveProperty("dayHeat");
  }
  const stale = await read(daily, worker(occupancy, dayHeat, 1000));
  expect(stale?.summary?.zones).toEqual([old]);
  expect(stale).not.toHaveProperty("dayHeat");
  expect((await read(daily, item))?.summary?.zones).toEqual([old]);
  for (const suffix of ["&occupancy=0", daily + "&occupancy=1"]) {
    expect((await call("snapshot?cameraIds=cam1" + suffix)).status).toBe(422);
  }
  for (const bad of [{ uncertain: -1 }, { current: .5 }, { current: 1 }, { p95: null }, { validSeconds: 0 },
    { elapsedSeconds: 7 }, { emptySeconds: 9 }, { personSeconds: -.1 }, { id: "private" }]) {
    expect(await read(daily, worker({ ...occupancy, ...bad }))).toBeUndefined();
  }
  expect(await read(daily, worker(occupancy, { ...dayHeat, dwell: [1] }))).toBeUndefined();
  fetcher.mockResolvedValueOnce(Response.json({ items: [worker(occupancy)] }));
  const reader = (await call("stream?cameraIds=cam1" + daily)).body!.getReader();
  try {
    await readFrame(reader);
    const event = await readFrame(reader);
    expect(event).toContain('"dayHeat":');
    expect(event).toContain('"occupancy":');
    expect(event).not.toContain('"active":');
  } finally { await reader.cancel(); }
});

it("改名保持原始分析规则和修订，旧窗口冲突，重画边界才切换修订", async () => {
  const first = await save();
  const rename = { ...first, cameras: first.cameras.map(c => ({
    ...c, zones: c.zones.map(z => ({ ...z, label: "展示区" })),
  })) };
  const second = await save(rename);
  expect(second).toEqual({ ...rename, version: 2 });
  expect(await (await call()).json()).toEqual(second);
  expect((await call("config", first)).status).toBe(409);
  const raw = withShopDb(db => db.prepare("SELECT payload FROM monitor_analytics WHERE shop=?").get(shopId));
  expect(JSON.parse(String(raw!.payload)).cameras).toEqual(first.cameras);
  const reset = await save({ ...first, version: 2 });
  expect(reset.cameras).toEqual(first.cameras);
  const changed = structuredClone(rename);
  changed.version = reset.version;
  changed.cameras[0].zones[0].polygon[1][0] = .8;
  const redrawn = await save(changed);
  expect(redrawn.cameras[0].revision).toBe(4);
  expect(redrawn.cameras[0].zones[0].label).toBe("展示区");
  expect(await (await call()).json()).toEqual(redrawn);
});

it("当日进出提示只取同店同源同标定的记录，按需启用且不污染旧客户端", async () => {
  const now = Date.parse("2026-06-15T16:20:00+08:00");
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const db = new DatabaseSync(join(root, "monitor", "traffic.sqlite"));
  try {
    const login = await unlock(new Request(site + "/api/merchant/monitor-session", {
      method: "POST", headers: { origin: site }, body: JSON.stringify({ accessKey: key }),
    }));
    cookie = login.headers.get("set-cookie")!.split(";")[0];
    await save();
    const cols = "shop TEXT, camera TEXT, source TEXT, quality TEXT, revision INTEGER, start INTEGER";
    db.exec(`CREATE TABLE heat_5m (${cols},valid_seconds REAL);
      CREATE TABLE entrance_flow_5m (${cols},uncertain INTEGER);`);
    const add = db.prepare("INSERT INTO entrance_flow_5m VALUES (?, 'cam1', 'door', 'main', ?, ?, 7)");
    const heat = db.prepare("INSERT INTO heat_5m VALUES (?, 'cam1', 'door', 'main', 1, ?, 300)");
    const from = now/1000-900;
    heat.run(shopId, from);
    add.run(otherShop,1,from);
    add.run(shopId,2,from);
    add.run(shopId,1,from-86400);
    let entries = 0;
    const fetcher = vi.fn(async () => Response.json({items:[{...item,summary:{...item.summary,entries,exits:0}}]}));
    vi.stubGlobal("fetch",fetcher);
    const read = async (suffix = "&indicators=1") => {
      const r = await call("snapshot?cameraIds=cam1&occupancy=1"+suffix);
      expect(r.status).toBe(200);
      return (await r.json()).items[0].summary;
    };
    expect(await read()).toMatchObject({doorStatus:"ok"});
    add.run(shopId,1,from);
    heat.run(shopId,from+600);
    expect(await read()).toMatchObject({doorStatus:"unreliable",interrupted:true});
    entries=1;
    expect(await read()).toMatchObject({doorStatus:"partial"});
    expect(await read("")).toEqual({...item.summary,entries,exits:0});
    db.exec("DROP TABLE heat_5m");
    expect(await read()).toMatchObject({current:1, doorStatus:"partial"});
    entries=0;
    expect(await read()).toMatchObject({current:1, doorStatus:"empty"});
  } finally {
    db.close();
    clock.mockRestore();
  }
});
