// @vitest-environment node
/** 地图入口的保存、坐标系、诊断读取顺序与归属范围。测试数据使用临时数据库。 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readScope } from "@/components/shops/map-pin-region";
import { GET as getMapConfig } from "@/app/api/merchant/shops/[id]/map-config/route";
import { GET as getGuestMap } from "@/app/api/shop-map/[cardId]/route";
import { PATCH, POST } from "@/app/api/merchant/shops/[id]/map-pin/route";
import { publicShop } from "@/domain/shops";
import { pinToWgs84, type ShopMapPin } from "@/domain/shop-map";
import { resolveShopLocation } from "@/domain/b1/shop-location";
import { wgs84ToGcj02 } from "../../../third-party/site-selection/geo";
import { createShop, getShop, saveShop } from "./store";
import { createHash } from "node:crypto";

vi.mock("@/server/merchant-context", () => import("@/test/merchant-context"));

const pin: ShopMapPin = { lat: 30.142, lng: 120.265, label: "测试店入口", crs: "gcj02", source: "amap" };
const cookie = "shop_manager=" + "a".repeat(64);
const owner = createHash("sha256").update("a".repeat(64)).digest("hex");
const url = "http://site.test/api/merchant/shops/demo/map-pin";
let dir: string;
beforeEach(() => {
  vi.stubEnv("DEMO_MERCHANT_OWNER", owner);
  dir = mkdtempSync(join(tmpdir(), "shop-map-pin-"));
  vi.stubEnv("SHOP_DATA_DIR", dir);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

it("同一门店配置在旧客户端保存时保留标注；主动移除后诊断重新使用登记地址", () => {
  const shop = createShop(owner, { name: "测试店", category: "restaurant" });
  const id = shop.merchant.id;
  const saved = saveShop(owner, id, {
    ...shop,
    merchant: { ...shop.merchant, address: "临街门面", mapPin: pin },
  });
  expect(publicShop(saved).merchant.mapPin).toBeUndefined();
  const oldClient = { ...saved.merchant };
  delete oldClient.mapPin;
  const unchanged = saveShop(owner, id, { ...saved, merchant: oldClient });
  expect(unchanged.merchant.mapPin).toEqual(pin);
  const cleared = saveShop(owner, id, { ...unchanged, merchant: { ...unchanged.merchant, mapPin: null } });
  expect(resolveShopLocation(cleared)).toEqual({
    label: "临街门面",
    registeredAddress: "临街门面",
    source: "registered",
  });
});

it("明确的会话位置优先，正式标点优先于历史私有 GPS；归一化底图保留高德原始点", () => {
  const original = { lat: 30.15, lng: 120.26 };
  const at = wgs84ToGcj02(original.lat, original.lng);
  const wgs = pinToWgs84({ ...at, crs: "gcj02" });
  expect(wgs.lat).toBeCloseTo(original.lat, 6);
  expect(wgs.lng).toBeCloseTo(original.lng, 6);
  expect(pinToWgs84({ ...original, crs: "wgs84" })).toEqual(original);
  const shop = createShop(owner, { name: "测试店", category: "restaurant" });
  const legacy = { latitude: 30.154, longitude: 120.254, label: "旧位置" };
  expect(resolveShopLocation(shop, undefined, legacy)).toMatchObject({
    source: "private",
    center: { crs: "wgs84" },
  });
  const current = { merchant: { ...shop.merchant, address: "文字地址", mapPin: pin } };
  expect(resolveShopLocation(current, undefined, legacy)).toMatchObject({
    registeredAddress: "文字地址",
    source: "shop",
    center: { lat: pin.lat, lng: pin.lng, crs: pin.crs },
  });
  expect(resolveShopLocation(current, { label: "参考的另一处分店" }, legacy)).toEqual({
    registeredAddress: "文字地址",
    label: "参考的另一处分店",
    source: "session",
  });
});

it("地图候选按经营范围预览，Demo 无 Cookie 可保存，确认时校验来源、坐标与版本", async () => {
  const shop = createShop(owner, { name: "测试店", category: "restaurant" });
  const id = shop.merchant.id,
    ctx = { params: Promise.resolve({ id }) };
  const req = (method: string, body: unknown, token = cookie, origin = "http://site.test") =>
    new Request(url, { method, headers: { cookie: token, origin }, body: JSON.stringify(body) });
  const payload = { version: shop.version, mapPin: pin };
  vi.stubEnv("DEMO_MERCHANT_OWNER", "outside-demo");
  expect((await PATCH(req("PATCH", payload, ""), ctx)).status).toBe(404);
  expect((await PATCH(req("PATCH", payload, "shop_manager=" + "b".repeat(64)), ctx)).status).toBe(404);
  vi.stubEnv("DEMO_MERCHANT_OWNER", owner);
  expect((await PATCH(req("PATCH", payload, cookie, "https://unrelated.test"), ctx)).status).toBe(403);
  expect((await PATCH(req("PATCH", { ...payload, mapPin: { ...pin, lat: 91 } }), ctx)).status).toBe(422);
  vi.stubEnv("B1_AMAP_WEB_KEY", "test-only");
  const provider = vi.fn(async () =>
    Response.json({
      status: "1",
      pois: [{ name: "测试饭店", location: "120.265,30.142", adname: "测试区", address: "测试路" }],
    }),
  );
  vi.stubGlobal("fetch", provider);
  vi.stubEnv("DEMO_MERCHANT_OWNER", "outside-demo");
  expect((await POST(req("POST", { query: "测试饭店" }, "shop_manager=" + "b".repeat(64)), ctx)).status).toBe(
    404,
  );
  expect(provider).not.toHaveBeenCalled();
  vi.stubEnv("DEMO_MERCHANT_OWNER", owner);
  const preview = await POST(req("POST", { query: "测试饭店", city: "杭州" }, ""), ctx);
  expect(preview.status).toBe(200);
  expect((await preview.json()).candidates).toMatchObject([
    { pin: { lat: pin.lat, lng: pin.lng, crs: "gcj02", source: "amap", label: "测试饭店" } },
  ]);
  expect(getShop(id)?.merchant.mapPin).toBeUndefined();
  const result = await PATCH(req("PATCH", payload, ""), ctx);
  expect(result.status).toBe(200);
  expect((await result.json()).shop.merchant.mapPin).toEqual(pin);
  expect((await PATCH(req("PATCH", { ...payload, mapPin: null }), ctx)).status).toBe(409);
  expect(getShop(id)?.merchant.mapPin).toEqual(pin);
});

it("百度底图按实际模型转换，确认草稿后 B1 使用归一化入口和原门店身份", async () => {
  const shop = createShop(owner, { name: "坐标回归餐馆", category: "restaurant" });
  const ctx = { params: Promise.resolve({ id: shop.merchant.id }) };
  vi.stubEnv("B1_BAIDU_MAP_AK", "coordinate-test-key");
  const datum = { lng: 120.265, lat: 30.142 };
  const expected = { lng: 120.2584, lat: 30.1362 };
  const provider = vi.fn(async (input: URL) => {
    expect(input.origin + input.pathname).toBe("https://api.map.baidu.com/geoconv/v2/");
    expect(input.searchParams.get("coords")).toBe("120.265,30.142");
    return Response.json({ status: 0, result: [{ x: expected.lng, y: expected.lat }] });
  });
  vi.stubGlobal("fetch", provider);
  const req = (method: string, body: unknown, token = cookie) =>
    new Request(url, {
      method,
      headers: { cookie: token, origin: "http://site.test" },
      body: JSON.stringify(body),
    });
  const bd = { mode: "convert", from: "bd09ll", to: "gcj02", point: datum };
  vi.stubEnv("DEMO_MERCHANT_OWNER", "outside-demo");
  expect((await POST(req("POST", bd, ""), ctx)).status).toBe(404);
  expect((await POST(req("POST", bd, "shop_manager=" + "b".repeat(64)), ctx)).status).toBe(404);
  vi.stubEnv("DEMO_MERCHANT_OWNER", owner);
  expect((await POST(req("POST", { ...bd, from: "wgs84" }), ctx)).status).toBe(422);
  expect((await POST(req("POST", { ...bd, point: { lat: 91, lng: 0 } }), ctx)).status).toBe(422);
  expect(provider).not.toHaveBeenCalled();
  for (const [from, to, model] of [
    ["bd09ll", "gcj02", "5"],
    ["gcj02", "bd09ll", "1"],
    ["wgs84", "bd09ll", "2"],
  ]) {
    const preview = await POST(req("POST", { ...bd, from, to }), ctx);
    expect(preview.status).toBe(200);
    expect(await preview.json()).toEqual({ point: expected, crs: to });
    expect(provider.mock.lastCall?.[0].searchParams.get("model")).toBe(model);
  }
  expect(getShop(shop.merchant.id)?.merchant.mapPin).toBeUndefined();
  const selected = {
    ...expected,
    source: "baidu",
    crs: "gcj02",
    label: "坐标回归餐馆",
    providerPoiId: "test-poi",
  };
  const save = (mapPin: unknown) => PATCH(req("PATCH", { version: shop.version, mapPin }), ctx);
  expect((await save({ ...selected, crs: "wgs84" })).status).toBe(422);
  expect((await save({ ...selected, source: "manual" })).status).toBe(422);
  const result = await save(selected);
  expect(result.status).toBe(200);
  const stored = getShop(shop.merchant.id)!;
  expect(stored.merchant.mapPin).toEqual(selected);
  expect(publicShop(stored).merchant.mapPin).toBeUndefined();
  expect(resolveShopLocation(stored).center).toEqual({ ...expected, crs: "gcj02" });
});

it("百度业务权限、坏坐标和传输故障不产生可确认的位置", async () => {
  const shop = createShop(owner, { name: "坐标错误回归", category: "restaurant" });
  const ctx = { params: Promise.resolve({ id: shop.merchant.id }) };
  const req = () =>
    new Request(url, {
      method: "POST",
      headers: { cookie, origin: "http://site.test" },
      body: JSON.stringify({ mode: "convert", from: "bd09ll", to: "gcj02", point: { lng: 120, lat: 30 } }),
    });
  vi.stubEnv("B1_BAIDU_MAP_AK", "coordinate-test-key");
  const provider = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ status: 240, message: "含私有数据的服务端诊断" }))
    .mockResolvedValueOnce(Response.json({ status: 0, result: [{ x: 120, y: null }] }))
    .mockRejectedValueOnce(new Error("含私有数据的传输错误"));
  vi.stubGlobal("fetch", provider);
  for (const message of ["未获授权", "坐标无效", "暂时不可用"]) {
    const out = await POST(req(), ctx);
    expect(out.status).toBe(503);
    const result = await out.json();
    expect(result.error).toContain(message);
    expect(result.error).not.toContain("私有数据");
    expect(result.point).toBeUndefined();
  }
  expect(getShop(shop.merchant.id)?.merchant.mapPin).toBeUndefined();
});

it("Demo 新浏览器可读取地图配置，经营范围、同源校验及私有缓存仍适用", async () => {
  const shop = createShop(owner, { name: "地图配置权限测试", category: "restaurant" });
  const ctx = { params: Promise.resolve({ id: shop.merchant.id }) };
  const endpoint = "http://site.test/api/merchant/shops/" + shop.merchant.id + "/map-config";
  const get = (headers?: Record<string, string>) => getMapConfig(new Request(endpoint, { headers }), ctx);
  const key = "test-only-browser-ak";
  vi.stubEnv("B1_BAIDU_MAP_AK", key);
  const forbiddenRequests: [Record<string, string>, number][] = [
    [{ cookie, origin: "https://another.test" }, 403],
    [{ cookie, "sec-fetch-site": "cross-site" }, 403],
  ];
  for (const [headers, expected] of forbiddenRequests) {
    const response = await get(headers);
    expect(response.status).toBe(expected);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(response.headers.get("Vary")).toContain("Cookie");
    expect(await response.text()).not.toContain(key);
  }
  vi.stubEnv("DEMO_MERCHANT_OWNER", "outside-demo");
  expect((await get({ cookie })).status).toBe(404);
  vi.stubEnv("DEMO_MERCHANT_OWNER", owner);
  const ok = await get({ origin: "http://site.test" });
  expect(ok.status).toBe(200);
  expect(ok.headers.get("Cache-Control")).toBe("private, no-store");
  expect(ok.headers.get("Vary")).toContain("Cookie");
  expect(await ok.json()).toEqual({ baiduBrowserAk: key });
  vi.stubEnv("B1_BAIDU_MAP_AK", "");
  const unconfigured = await get({ cookie });
  expect(unconfigured.status).toBe(200);
  expect(await unconfigured.json()).toEqual({ baiduBrowserAk: null });
});

it("百度选点用随包区划确定城市，区县重名时等待经营者补充，整个过程独立于网络", async () => {
  const shop = createShop(owner, { name: "区划测试", category: "restaurant" });
  const ctx = { params: Promise.resolve({ id: shop.merchant.id }) };
  const network = vi.fn(() => {
    throw new Error("区划接口不应访问外部地图");
  });
  vi.stubGlobal("fetch", network);
  const resolve = async (scope: { province?: string; city?: string; district?: string }) => {
    const res = await POST(
      new Request(url, {
        method: "POST",
        headers: { cookie, origin: "http://site.test" },
        body: JSON.stringify({ mode: "area", ...scope }),
      }),
      ctx,
    );
    expect(res.status).toBe(200);
    return res.json();
  };
  const registered = readScope("萧山区蜀山街道御湖城农业局右（邮政银行边上）", true);
  expect(await resolve(registered)).toEqual({ city: "杭州市", district: "萧山区" });
  expect(await resolve(readScope("浙江省杭州市萧山区蜀山街道御湖城", true))).toEqual({
    city: "杭州市",
    district: "萧山区",
  });
  expect(await resolve({ city: "杭州" })).toEqual({ city: "杭州市", district: "" });
  expect(await resolve({ city: "杭州", district: "萧山" })).toEqual({ city: "杭州市", district: "萧山区" });
  expect(await resolve({ city: "萧山" })).toEqual({ city: "杭州市", district: "萧山区" });
  expect(await resolve({ district: "朝阳区" })).toEqual({ city: "", district: "朝阳区", needsCity: true });
  expect(await resolve({ city: "北京", district: "朝阳区" })).toEqual({ city: "北京市", district: "朝阳区" });
  expect(await resolve({ district: "城口县" })).toEqual({ city: "重庆市", district: "城口县" });
  expect(await resolve({ province: "福建", district: "鼓楼区" })).toEqual({
    city: "福州市",
    district: "鼓楼区",
  });
  expect(await resolve({ province: "江苏", district: "鼓楼区" })).toEqual({
    city: "",
    district: "鼓楼区",
    needsCity: true,
  });
  expect(await resolve({ district: "未登记行政区" })).toEqual({
    city: "",
    district: "未登记行政区",
    needsCity: true,
  });
  expect(network).not.toHaveBeenCalled();
});

it("设备坐标可反查国内地图行政区，转换 GCJ-02 并正确处理直辖市", async () => {
  const shop = createShop(owner, { name: "设备反查测试", category: "restaurant" });
  const ctx = { params: Promise.resolve({ id: shop.merchant.id }) };
  vi.stubEnv("B1_AMAP_WEB_KEY", "reverse-test-key");
  vi.stubEnv("B1_TENCENT_MAP_KEY", "");
  vi.stubEnv("B1_OSM_FALLBACK", "0");
  const provider = vi
    .fn()
    .mockResolvedValueOnce(
      Response.json({
        status: "1",
        regeocode: { addressComponent: { province: "浙江省", city: "杭州市", district: "萧山区" } },
      }),
    )
    .mockResolvedValueOnce(
      Response.json({
        status: "1",
        regeocode: { addressComponent: { province: "上海市", city: [], district: "黄浦区" } },
      }),
    );
  vi.stubGlobal("fetch", provider);
  /** 提交设备 WGS84 坐标并返回入口接口的行政区结果。 */
  const reverse = (point: { lat: number; lng: number }) =>
    POST(
      new Request(url, {
        method: "POST",
        headers: { cookie, origin: "http://site.test" },
        body: JSON.stringify({ mode: "reverse", point }),
      }),
      ctx,
    );

  const wgs = { lat: 30.142, lng: 120.265 };
  const hangzhou = await reverse(wgs);
  expect(hangzhou.status).toBe(200);
  expect(await hangzhou.json()).toEqual({
    area: { city: "杭州市", district: "萧山区", province: "浙江省" },
  });
  const gcj = wgs84ToGcj02(wgs.lat, wgs.lng);
  expect(provider.mock.calls[0][0].searchParams.get("location")).toBe(`${gcj.lng},${gcj.lat}`);

  expect(await (await reverse({ lat: 31.2304, lng: 121.4737 })).json()).toEqual({
    area: { city: "上海市", district: "黄浦区", province: "上海市" },
  });
});

it("无国内地图密钥时设备反查使用 Photon，并忽略街道级伪区县", async () => {
  const shop = createShop(owner, { name: "备用地图反查", category: "restaurant" });
  const ctx = { params: Promise.resolve({ id: shop.merchant.id }) };
  vi.stubEnv("B1_AMAP_WEB_KEY", "");
  vi.stubEnv("B1_TENCENT_MAP_KEY", "");
  vi.stubEnv("B1_OSM_FALLBACK", "1");
  vi.stubEnv("B1_PHOTON_URL", "https://reverse.example.test");
  const provider = vi.fn(async (input: URL) => {
    expect(input.origin + input.pathname).toBe("https://reverse.example.test/reverse");
    expect(input.searchParams.get("lat")).toBe("30.142");
    expect(input.searchParams.get("lon")).toBe("120.265");
    return Response.json({
      features: [
        {
          properties: { state: "浙江省", city: "杭州市", district: "蜀山街道" },
          geometry: { coordinates: [120.265, 30.142] },
        },
      ],
    });
  });
  vi.stubGlobal("fetch", provider);
  const response = await POST(
    new Request(url, {
      method: "POST",
      headers: { cookie, origin: "http://site.test" },
      body: JSON.stringify({ mode: "reverse", point: { lat: 30.142, lng: 120.265 } }),
    }),
    ctx,
  );
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ area: { city: "杭州市", province: "浙江省" } });
  expect(provider).toHaveBeenCalledTimes(1);
});

/** 独立顾客请求没有商家 cookie，也不提供用于绘图的坐标。 */
function guestMap(cardId: string, suffix = "") {
  const request = new Request("http://site.test/api/shop-map/" + cardId + suffix);
  return getGuestMap(request, { params: Promise.resolve({ cardId }) });
}

it("顾客地图逐次核验入口和公开状态，A2 单独开放也能显示已保存的门店入口", async () => {
  const draft = createShop(owner, { name: "顾客地图验收店", category: "restaurant" });
  const id = draft.merchant.id;
  const card = draft.cards[0].cardId;
  const staged = saveShop(owner, id, { ...draft, merchant: { ...draft.merchant, mapPin: pin } });
  expect((await guestMap(card)).status).toBe(404);
  const active = saveShop(owner, id, { ...staged, status: "active", enabledApps: ["a2"] });
  const first = await guestMap(card.toLowerCase());
  expect(first.status).toBe(200);
  expect(first.headers.get("cache-control")).toContain("no-store");
  expect(await first.json()).toEqual({ map: { provider: "osm", crs: "wgs84", ...pinToWgs84(pin) } });

  const moved = saveShop(owner, id, { ...active, merchant: { ...active.merchant,
    mapPin: { ...pin, source: "manual", crs: "wgs84", lat: 31, lng: 119 } } });
  expect(await (await guestMap(card)).json()).toEqual({ map: { provider: "osm", crs: "wgs84", lat: 31, lng: 119 } });
  const paused = saveShop(owner, id, { ...moved, status: "paused" });
  expect((await guestMap(card)).status).toBe(404);
  const cleared = saveShop(owner, id, { ...paused, status: "active", merchant: { ...paused.merchant, mapPin: null } });
  expect((await guestMap(card)).status).toBe(404);
  const replaced = saveShop(owner, id, { ...cleared, merchant: { ...cleared.merchant, mapPin: pin },
    cards: [{ ...cleared.cards[0], pointId: "new-entrance", cardId: "" }] });
  expect((await guestMap(card)).status).toBe(404);
  expect((await guestMap(replaced.cards[0].cardId)).status).toBe(200);
  expect((await guestMap("UNKNOWN")).status).toBe(404);
  saveShop(owner, id, { ...replaced, enabledApps: [] });
  expect((await guestMap(replaced.cards[0].cardId)).status).toBe(200);
});

it("百度顾客地图仅转换当前门店已确认的坐标，失败可重试，成功转换由后续访客复用", async () => {
  const draft = createShop(owner, { name: "百度顾客验收店", category: "restaurant" });
  const baiduPin = { ...pin, source: "baidu" as const, providerPoiId: "private-poi", lng: 117.2, lat: 39.11 };
  const shop = saveShop(owner, draft.merchant.id, { ...draft, status: "active", enabledApps: ["a3"],
    merchant: { ...draft.merchant, mapPin: baiduPin } });
  const card = shop.cards[0].cardId;
  vi.stubEnv("B1_BAIDU_MAP_AK", "");
  expect((await guestMap(card)).status).toBe(503);
  vi.stubEnv("B1_BAIDU_MAP_AK", "domain-restricted-test-ak");
  const provider = vi.fn()
    .mockResolvedValueOnce(Response.json({ status: 240 }))
    .mockResolvedValueOnce(Response.json({ status: 0, result: [{ x: 117.207, y: 39.116 }] }));
  vi.stubGlobal("fetch", provider);
  expect((await guestMap(card)).status).toBe(503);
  const [first, second] = await Promise.all([guestMap(card, "?lat=0&lng=0"), guestMap(card)]);
  const expected = { map: { provider: "baidu", crs: "bd09ll", browserAk: "domain-restricted-test-ak",
    lng: 117.207, lat: 39.116 } };
  expect(await first.json()).toEqual(expected);
  expect(await second.json()).toEqual(expected);
  expect(await (await guestMap(card)).json()).toEqual(expected);
  expect(provider).toHaveBeenCalledTimes(2);
  expect(provider.mock.calls[1][0].searchParams.get("coords")).toBe("117.2,39.11");
  expect(provider.mock.calls[1][0].searchParams.get("model")).toBe("1");
});
