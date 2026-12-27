/** 门店标注回归。模拟供应商原始响应，确保行政区、候选和门店入口各自保持明确。 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { pinSearchSchema, searchMapPin } from "./map-candidates";

const signal = new AbortController().signal;
const run = (params: Record<string, unknown>) => searchMapPin(pinSearchSchema.parse(params), signal);
const envKeys = [
  "B1_AMAP_WEB_KEY",
  "AMAP_WEB_SERVICE_KEY",
  "AMAP_MAPS_API_KEY",
  "B1_TENCENT_MAP_KEY",
  "TENCENT_MAP_KEY",
  "B1_PHOTON_URL",
];
beforeEach(() => {
  envKeys.forEach((k) => vi.stubEnv(k, ""));
  vi.stubEnv("B1_OSM_FALLBACK", "0");
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function mockMap(f: (url: URL) => unknown) {
  const calls: URL[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: URL) => {
      calls.push(url);
      return Response.json(f(url));
    }),
  );
  return calls;
}

it("公共 Photon 仅响应明确提交的搜索，输入时不会向服务器发送店名", async () => {
  vi.stubEnv("B1_OSM_FALLBACK", "1");
  const calls = mockMap(() => {
    throw new Error("unexpected request");
  });
  expect(await run({ mode: "suggest", query: "湘江春", district: "萧山区" })).toMatchObject({
    manualSearchOnly: true,
    candidates: [],
  });
  expect(calls).toHaveLength(0);
});

it("高德输入提示保留无坐标建议，完整检索返回同城多个带身份及类型的可选门店", async () => {
  vi.stubEnv("B1_AMAP_WEB_KEY", "test");
  const calls = mockMap((url) =>
    url.pathname.includes("inputtips")
      ? {
          status: "1",
          tips: [
            { name: "湘江春", district: "浙江省杭州市萧山区", location: [], typecode: "050000" },
            {
              name: "湘江春分店",
              district: "浙江省杭州市萧山区",
              location: "120.27,30.14",
              id: "abc",
              typecode: "050000",
            },
          ],
        }
      : {
          status: "1",
          pois: [
            {
              name: "湘江春门店A",
              cityname: "杭州市",
              adname: "萧山区",
              id: "one",
              location: "120.25,30.14",
              type: "餐饮;湘菜",
            },
            {
              name: "湘江春门店B",
              cityname: "杭州市",
              adname: "萧山区",
              id: "two",
              location: "120.26,30.15",
              type: "餐饮;湘菜",
            },
            { name: "湘江路", cityname: "苏州市", adname: "高新区", location: "120.63,31.29", type: "道路" },
          ],
        },
  );
  const input = { city: "杭州", district: "萧山区", query: "湘江春" };
  expect(await run({ ...input, mode: "suggest" })).toMatchObject({
    suggestions: [{ name: "湘江春", category: "餐饮" }],
    candidates: [{ id: "abc", kind: "place", pin: { crs: "gcj02" } }],
  });
  expect(await run(input)).toMatchObject({
    candidates: [
      { id: "one", kind: "place" },
      { id: "two", kind: "place" },
    ],
  });
  expect(calls.map((c) => c.pathname)).toEqual(["/v3/assistant/inputtips", "/v5/place/text"]);
});

it("高德无结果继续尝试配置的腾讯地点服务，城市范围和设备排序分别传递", async () => {
  vi.stubEnv("B1_AMAP_WEB_KEY", "test");
  vi.stubEnv("B1_TENCENT_MAP_KEY", "test");
  const calls = mockMap((url) =>
    url.hostname.includes("amap")
      ? { status: "1", pois: [] }
      : {
          status: 0,
          data: [
            {
              id: "ref",
              title: "农业农村局",
              category: "政府机关",
              location: { lat: 30.14, lng: 120.26 },
              ad_info: { city: "杭州市", district: "萧山区" },
            },
          ],
        },
  );
  expect(
    await run({ city: "杭州", district: "萧山区", query: "农业农村局", focus: { lat: 30.14, lng: 120.26 } }),
  ).toMatchObject({ candidates: [{ id: "ref", kind: "landmark", pin: { source: "tencent" } }] });
  expect(calls[1].searchParams.get("boundary")).toMatch(/^region\(杭州,0,30\.,?[\d.]+,120\./);
});

it("同名行政区缺少城市时要求补城市，不把全国任一结果当作候选", async () => {
  vi.stubEnv("B1_AMAP_WEB_KEY", "unit-ambiguous");
  const calls = mockMap(() => ({
    status: "1",
    districts: [
      { name: "鼓楼区", adcode: "320106", level: "district", center: "118.78,32.06" },
      { name: "鼓楼区", adcode: "350102", level: "district", center: "119.30,26.08" },
    ],
  }));
  expect(await run({ district: "鼓楼区", query: "小店" })).toMatchObject({ needsCity: true, candidates: [] });
  expect(calls.map((c) => c.pathname)).toEqual(["/v3/config/district"]);
});

it("纯高德配置可按唯一登记区县取得父城市和真实边界；设备精度与入口坐标独立", async () => {
  vi.stubEnv("B1_AMAP_WEB_KEY", "test");
  mockMap((url) =>
    url.pathname.endsWith("/regeo")
      ? {
          status: "1",
          regeocode: {
            addressComponent: {
              city: "杭州市",
              district: "萧山区",
              adcode: "330109",
            },
          },
        }
      : {
          status: "1",
          districts: [
            {
              name: "萧山区",
              adcode: "330109",
              level: "district",
              center: "120.26,30.18",
              polyline: "120.08,29.85;120.69,29.85;120.69,30.30;120.08,30.30;120.08,29.85",
            },
          ],
        },
  );
  const region = { mode: "region", district: "萧山区" };
  const data = await run({ ...region, focus: { lat: 30.14, lng: 120.26 } });
  expect(data).toMatchObject({
    focusMatches: true,
    region: {
      city: "杭州市",
      district: "萧山区",
      bbox: [expect.any(Number), expect.any(Number), expect.any(Number), expect.any(Number)],
    },
  });
  expect(await run({ ...region, focus: { lat: 34.97, lng: 104.08 } })).toMatchObject({ focusMatches: false });
});

it("腾讯按行政编码取得边界；未获可选边界权限时仍可用设备逆地理编码确认行政区", async () => {
  vi.stubEnv("B1_TENCENT_MAP_KEY", "test");
  const calls = mockMap((url) => {
    const q = url.searchParams;
    if (url.pathname.includes("geocoder"))
      return { status: 0, result: { ad_info: { city: "杭州市", district: "萧山区" } } };
    const district = { id: "330100", fullname: "杭州市", location: { lng: 120.2, lat: 30.25 } };
    if (q.get("get_polygon") === "1") return { status: 110, message: "scope unavailable" };
    return { status: 0, result: [[district]] };
  });
  expect(await run({ mode: "region", city: "杭州", focus: { lat: 30.15, lng: 120.26 } })).toMatchObject({
    region: { city: "杭州市" },
    focusMatches: true,
  });
  expect(
    calls.some((c) => c.searchParams.get("keyword") === "330100" && c.searchParams.get("get_polygon") === "1"),
  ).toBe(true);
  expect(calls.at(-1)?.pathname).toBe("/ws/geocoder/v1/");
});

it("Photon 使用行政区返回的真实范围，异地相似路名被丢弃，地标可预览", async () => {
  vi.stubEnv("B1_OSM_FALLBACK", "1");
  vi.stubEnv("B1_PHOTON_URL", "https://scoped.example.test");
  const feature = (
    name: string,
    city: string,
    type: string,
    key: string,
    value: string,
    lon: number,
    lat: number,
    extra = {},
  ) => ({
    properties: { name, city, type, osm_key: key, osm_value: value, ...extra },
    geometry: { coordinates: [lon, lat] },
  });
  const calls = mockMap((url) => ({
    features:
      url.searchParams.get("q") === "杭州市 萧山区"
        ? [
            feature("萧山区", "杭州市", "district", "place", "city", 120.26, 30.18, {
              extent: [120.07, 30.3, 120.69, 29.85],
            }),
          ]
        : [
            feature("湘江路", "苏州市", "street", "highway", "road", 120.54, 31.3),
            feature("御湖城", "杭州市", "locality", "landuse", "residential", 120.26, 30.13, {
              district: "蜀山街道",
            }),
          ],
  }));
  expect(
    await run({ query: "御湖城", city: "杭州市", district: "萧山区", focus: { lat: 34.9, lng: 104.07 } }),
  ).toMatchObject({ candidates: [{ kind: "landmark", pin: { label: "御湖城", crs: "wgs84" } }] });
  expect(calls.at(-1)?.searchParams.get("bbox")).toBe("120.07,29.85,120.69,30.3");
  expect(calls.at(-1)?.searchParams.get("lon")).toBe("120.26");
});

it("备用 Photon 无匹配时返回数据源与覆盖限制，供前端区别于已确认无此门店", async () => {
  vi.stubEnv("B1_OSM_FALLBACK", "1");
  vi.stubEnv("B1_PHOTON_URL", "https://coverage.example.test");
  const calls = mockMap(() => ({ features: [] }));
  expect(await run({ query: "湘江春" })).toEqual({
    candidates: [],
    suggestions: [],
    provider: "osm",
    coverageLimited: true,
  });
  expect(calls).toHaveLength(1);
  expect(calls[0].pathname).toBe("/api/");
});

it("上游拒绝访问与正常零结果分别呈现，已取消的请求不会重试", async () => {
  vi.stubEnv("B1_AMAP_WEB_KEY", "test");
  mockMap(() => ({ status: "0", info: "INVALID_USER_KEY" }));
  await expect(run({ query: "门店", city: "杭州" })).rejects.toMatchObject({ status: 503 });
  mockMap(() => ({ status: "1", pois: [] }));
  expect(await run({ query: "门店", city: "杭州" })).toMatchObject({ candidates: [] });
  const calls = mockMap(() => ({}));
  const abort = new AbortController();
  abort.abort();
  await expect(searchMapPin(pinSearchSchema.parse({ query: "门店" }), abort.signal)).rejects.toMatchObject({
    name: "AbortError",
  });
  expect(calls).toHaveLength(0);
});
