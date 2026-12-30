// @vitest-environment node
/** B1 百度 Web 服务契约。只替换网络传输，核对请求、坐标、地点引用和错误回执。 */
import { afterEach, expect, it, vi } from "vitest";
import { baiduMapProvider } from "./baidu";

const ak = "baidu-server-fixture";
const uid = "1234567890abcdef12345678";
const shop = { name: "门店", lng: 120.15, lat: 30.25 };
const point = { lng: 120.151, lat: 30.252 };

/** 按调用顺序提供百度响应，并返回待核对的实际出站网址。 */
function capture(...responses: unknown[]): URL[] {
  const calls: URL[] = [];
  vi.stubGlobal("fetch",
    /** 仅在测试内记录请求，避免触发真实地图调用。 */
    async (url: URL): Promise<Response> => {
      calls.push(url);
      return Response.json(responses.shift());
    },
  );
  return calls;
}

afterEach(
  /** 用例结束后恢复网络环境。 */
  (): void => { vi.unstubAllGlobals(); },
);

it("地理编码只接受可信的具体位置",
  /** 省市中心不能作为后续门店调查的起点。 */
  async (): Promise<void> => {
    const calls = capture(
      { status: 0, result: { location: point, precise: 1, level: "", confidence: 100 } },
      { status: 0, result: { location: point, precise: 0, level: "城市" } },
    );
    const provider = baiduMapProvider(ak);
    expect(await provider.geocode("新城路1号", "杭州市")).toMatchObject(point);
    expect(Object.fromEntries(calls[0].searchParams)).toMatchObject({
      address: "新城路1号", city: "杭州市", ret_coordtype: "gcj02ll", ak,
    });
    const report = vi.fn();
    expect(await provider.geocode("杭州市", "", undefined, report)).toBeUndefined();
    expect(report).toHaveBeenCalledWith("coarse");
  },
);

it("周边概览不限行业，定向检索按原词和半径查询，两者均以 GCJ-02 保留来源",
  /** 核对百度两种地点结构、请求经纬度顺序及样本截断。 */
  async (): Promise<void> => {
    const place = { uid, name: "晨光车行" };
    const calls = capture(
      { status: 0, result: { pois: [{ ...place, addr: "新城路1号", point: { x: point.lng, y: point.lat },
        tag: "生活服务", classified_poi_tag: "生活服务;车辆维修" }] } },
      { status: 0, total: 28, results: [{ ...place, address: "新城路1号", location: point,
        detail_info: { classified_poi_tag: "自行车维修" } }] },
    );
    const provider = baiduMapProvider(ak);
    const nearby = await provider.nearby(shop, {}, 650);
    const targeted = await provider.nearby(shop, { keyword: "车行" }, 650);
    for (const url of calls) {
      expect(url.origin).toBe("https://api.map.baidu.com");
      expect(url.searchParams.get("location")?.split(",").map(Number)).toEqual([shop.lat, shop.lng]);
      expect(Object.fromEntries(url.searchParams)).toMatchObject({ radius: "650", ret_coordtype: "gcj02ll", ak });
    }
    expect(calls[0].pathname).toContain("/reverse_geocoding/v3");
    expect(calls[0].searchParams.has("poi_types")).toBe(false);
    expect(Object.fromEntries(calls[0].searchParams)).toMatchObject({ coordtype: "gcj02ll", extensions_poi: "1" });
    expect(calls[1].pathname).toBe("/place/v3/around");
    expect(calls[1].searchParams.has("tag")).toBe(false);
    expect(calls[1].searchParams.get("filter") ?? "").not.toContain("industry_type");
    expect(Object.fromEntries(calls[1].searchParams)).toMatchObject({
      query: "车行", coord_type: "2", radius_limit: "true", scope: "2",
    });
    const expected = { ...point, name: place.name, address: "新城路1号", references: [{ source: "百度地图", id: uid }] };
    expect(nearby.places).toMatchObject([{ ...expected, category: "生活服务;车辆维修" }]);
    expect(targeted).toMatchObject({ raw: 1, limited: true, places: [{ ...expected, category: "自行车维修" }] });
    expect(JSON.stringify([nearby, targeted])).not.toContain(ak);
  },
);

it("取消或超范围的调查不出站，空结果与无效响应分开处理",
  /** 既不能将错误响应当成有效空列表，也不能透传含有密钥的错误消息。 */
  async (): Promise<void> => {
    const calls = capture(
      { status: 0, result: { pois: [] } }, { status: 0, result: {} },
      { status: 0, total: 0, results: [] }, { status: 0, total: 1, results: [{ uid }] }, { status: 240, message: ak },
    );
    const provider = baiduMapProvider(ak);
    const query = { keyword: "车行" };
    await expect(provider.nearby(shop, query, 800, AbortSignal.abort())).rejects.toMatchObject({ name: "AbortError" });
    await expect(provider.nearby(shop, {}, 3001)).rejects.toThrow();
    expect(calls).toHaveLength(0);
    await expect(provider.nearby(shop, {}, 800)).resolves.toMatchObject({ raw: 0, places: [] });
    await expect(provider.nearby(shop, {}, 800)).rejects.toThrow();
    await expect(provider.nearby(shop, query, 800)).resolves.toMatchObject({ raw: 0, places: [] });
    await expect(provider.nearby(shop, query, 800)).rejects.toThrow();
    await expect(provider.nearby(shop, query, 800)).rejects.not.toThrow(ak);
  },
);

it("只接收原始编号匹配的详情，普通价格不推算为人均消费",
  /** 即使名称相同，也不能把另一地点的详细资料归到本轮引用。 */
  async (): Promise<void> => {
    const row = { uid, name: "晨光车行", detail_info: { overall_rating: "4.6", shop_hours: "09:00-18:00", price: "29" } };
    const calls = capture({ status: 0, results: [row] }, { status: 0, results: [{ ...row, uid: "other" }] });
    const provider = baiduMapProvider(ak);
    const detail = await provider.detail(uid);
    expect(calls[0].searchParams.get("uid")).toBe(uid);
    expect(detail).toMatchObject({ reference: { source: "百度地图", id: uid }, rating: 4.6, openingHours: "09:00-18:00" });
    expect(detail?.averagePrice).toBeUndefined();
    expect(await provider.detail(uid)).toBeUndefined();
  },
);

it("保留到店步行路线的方向、轨迹和秒数",
  /** 路线参数为纬经度，返回的轨迹为经纬度。 */
  async (): Promise<void> => {
    const steps = [{ path: "120.151,30.252;120.151,30.25" }, { path: "120.151,30.25;120.15,30.25" }];
    const times = { distance: 390, duration: 281 };
    const calls = capture(
      { status: 0, result: { routes: [{ ...times, steps }] } },
      { status: 0, result: { routes: [{ ...times, steps: [steps[0], {}, steps[1]] }] } },
    );
    const provider = baiduMapProvider(ak);
    const origin = { ...point, name: "车行" };
    const route = await provider.walk(origin, shop);
    const params = calls[0].searchParams;
    expect(Object.fromEntries(params)).toMatchObject({ coord_type: "gcj02", ret_coordtype: "gcj02" });
    expect(params.get("origin")?.split(",").map(Number)).toEqual([point.lat, point.lng]);
    expect(params.get("destination")?.split(",").map(Number)).toEqual([shop.lat, shop.lng]);
    expect(route).toMatchObject({
      distanceMeters: 390, durationSeconds: 281, path: [[120.151, 30.252], [120.151, 30.25], [120.15, 30.25]],
    });
    expect(await provider.walk(origin, shop)).toMatchObject({ distanceMeters: 390, durationSeconds: 281, path: [] });
  },
);
