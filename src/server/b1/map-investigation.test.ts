// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { investigateMap } from "./map-investigation";
import { openStreetMapProvider } from "./maps/openstreetmap";
import { place } from "./maps/providers";
import { reconcilePlaces } from "./maps/merge";

const allKeys = [
  "B1_AMAP_WEB_KEY",
  "AMAP_WEB_SERVICE_KEY",
  "AMAP_MAPS_API_KEY",
  "B1_TENCENT_MAP_KEY",
  "TENCENT_MAP_KEY",
  "B1_OSM_FALLBACK",
  "B1_OSM_DEMO_ROUTING",
];
const center = { lat: 31.23, lng: 121.5, crs: "gcj02" as const };

describe("门店周边调查", () => {
  beforeEach(() => {
    for (const key of allKeys) vi.stubEnv(key, "");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });
  it("Photon 精确地标优先，城市与区县字段用于核对，多个同名城内地点待确认", async () => {
    vi.stubEnv("B1_PHOTON_URL", "https://geo-city-test.invalid");
    const seen: string[] = [];
    const geo = (name: string, city: string, lng: number, id: number) => ({
      geometry: { coordinates: [lng, 31.23] },
      properties: {
        name,
        city,
        state: city,
        district: "陆家嘴街道",
        type: "house",
        osm_type: "W",
        osm_id: id,
        osm_key: "building",
      },
    });
    vi.stubGlobal("fetch", async (url: URL) => {
      const q = url.searchParams.get("q")!;
      seen.push(q);
      return Response.json({
        features:
          q === "港湾大厦"
            ? [geo(q, "北京市", 116, 1), geo(q, "上海市", 121.5, 2)]
            : q === "上海市 上海市港湾大厦"
              ? []
              : [geo("双塔楼", "上海市", 121.5, 3), geo("双塔楼", "上海市", 121.55, 4)],
      });
    });
    const provider = openStreetMapProvider();
    expect((await provider.geocode("港湾大厦", "上海市浦东新区"))?.name).toBe("港湾大厦");
    expect(seen[0]).toBe("港湾大厦");
    expect(await provider.geocode("双塔楼", "上海市")).toBeUndefined();
  });
  it("缺门店位置时先补充，停用所有来源后不返回虚构调查", async () => {
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    expect((await investigateMap({ origin: "甲大厦" })).status).toBe("needs_input");
    vi.stubEnv("B1_OSM_FALLBACK", "0");
    const pinned = await investigateMap({center,address:"已确认入口"});
    expect(pinned.status).toBe("ready");
    expect(pinned.center).toMatchObject({lat:center.lat,lng:center.lng,name:"已确认入口"});
    const unavailable = await investigateMap({ center, keyword: "咖啡" });
    expect(unavailable.center?.lat).toBe(center.lat);
    expect(unavailable.status).toBe("unavailable");
    expect(unavailable.counts).toBeUndefined();
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("按当前店址查高德周边与实际步行路线，并标明清单上限和路网耗时", async () => {
    vi.stubEnv("B1_AMAP_WEB_KEY", "fixture-only");
    const urls: URL[] = [];
    vi.stubGlobal("fetch", async (url: URL) => {
      urls.push(url);
      const data = url.pathname.includes("geocode")
        ? { geocodes: [{ formatted_address: "甲大厦南门", location: "121.501,31.235", level: "兴趣点" }] }
        : url.pathname.includes("walking")
          ? {
              route: {
                paths: [
                  {
                    distance: "910",
                    cost: { duration: "740" },
                    steps: [{ polyline: "121.501,31.235;121.5,31.23" }],
                  },
                ],
              },
            }
          : {
              count: "85",
              pois: [
                {
                  name: "乙咖啡",
                  id: "a",
                  location: "121.5001,31.23",
                  address: "三楼",
                  indoor: { truefloor: "3F" },
                },
                {
                  name: "乙咖啡",
                  id: "b",
                  location: "121.5001,31.23",
                  address: "一楼",
                  indoor: { truefloor: "1F" },
                },
              ],
            };
      return Response.json({ status: "1", ...data });
    });
    const result = await investigateMap({
      center,
      keyword: "咖啡",
      origin: "甲大厦南门",
      radiusMeters: 800,
    });
    expect(result.status).toBe("ready");
    expect(result.source).toBe("高德地图");
    expect(result.counts).toMatchObject({ raw: 2, unique: 2, ambiguous: 2 });
    expect(result.route).toMatchObject({
      source: "高德地图",
      distanceMeters: 910,
      durationSeconds: 740,
      path: [
        [121.501, 31.235],
        [121.5, 31.23],
      ],
    });
    expect(result.notes.join(" ")).toContain("样本");
    expect(JSON.stringify(result)).not.toContain("fixture-only");
    expect(urls.find((x) => x.pathname.includes("walking"))?.searchParams.get("destination")).toBe(
      "121.500000,31.230000",
    );
  });
  it("国内双源中一个失败时仍交付已有观测，超半径结果不会混入", async () => {
    vi.stubEnv("B1_AMAP_WEB_KEY", "a");
    vi.stubEnv("B1_TENCENT_MAP_KEY", "b");
    vi.stubGlobal("fetch", async (url: URL) =>
      url.host === "restapi.amap.com"
        ? Response.json({ status: "0" })
        : Response.json({
            status: 0,
            data: [
              { id: "1", title: "近处", location: { lat: 31.231, lng: 121.5 } },
              { id: "2", title: "远处", location: { lat: 31.25, lng: 121.5 } },
            ],
          }),
    );
    const result = await investigateMap({ center, keyword: "咖啡", radiusMeters: 500 });
    expect(result.status).toBe("partial");
    expect(result.source).toBe("腾讯地图");
    expect(result.counts).toMatchObject({ raw: 2, unique: 1, removed: 1 });
  });
  it("保留供应方身份，近似店名不同楼层保持分开；合并引用仍能回溯", async () => {
    const items = [
      place("高德", "a", "乙咖啡", center, "甲路2号", center, "1F"),
      place("腾讯", "b", "乙咖啡", center, "甲路2号", center, "1F"),
      place("高德", "a", "乙咖啡", center, "甲路2号", center, "1F"),
    ];
    expect((await reconcilePlaces(items)).places).toMatchObject([
      { references: [{ id: "a" }, { id: "b" }] },
    ]);
    items.push(place("腾讯", "c", "乙咖啡", center, "甲路2号", center, "3F"));
    const { places: merged, checked } = await reconcilePlaces(items);
    expect(checked).toBe(true);
    expect(merged).toHaveLength(2);
    expect(merged.every((x) => x.needsReview)).toBe(true);
  });
  it("Python 上游缺失时保留所有不同来源 ID，并将调查标记为部分完成", async () => {
    vi.stubEnv("B1_MAP_PYTHON", "/no/python/fixture");
    vi.stubEnv("B1_AMAP_WEB_KEY", "fixture");
    vi.stubGlobal("fetch", async () =>
      Response.json({
        status: "1",
        count: "2",
        pois: [
          { name: "同一品牌", id: "a", location: "121.5,31.23" },
          { name: "同一品牌", id: "b", location: "121.5,31.23" },
        ],
      }),
    );
    const result = await investigateMap({ center, keyword: "同一品牌" });
    expect(result.status).toBe("partial");
    expect(result.places).toHaveLength(2);
    expect(result.notes.join(" ")).toContain("仅合并了相同来源 ID");
  });
  it("路线查询失败时记录缺口，不产生伪造直线步行路线", async () => {
    vi.stubEnv("B1_TENCENT_MAP_KEY", "fixture");
    vi.stubGlobal("fetch", async (url: URL) =>
      Response.json(
        url.pathname.includes("geocoder")
          ? { status: 0, result: { title: "甲楼", level: 10, location: center } }
          : { status: 0, result: { routes: [] } },
      ),
    );
    const result = await investigateMap({ center, origin: "甲楼" });
    expect(result.status).toBe("partial");
    expect(result.route).toBeUndefined();
  });
  it("腾讯路网的分钟、压缩坐标正确转换", async () => {
    vi.stubEnv("B1_TENCENT_MAP_KEY", "fixture");
    vi.stubGlobal("fetch", async (url: URL) =>
      Response.json(
        url.pathname.includes("geocoder")
          ? { status: 0, result: { title: "甲楼", level: 10, location: center } }
          : {
              status: 0,
              result: { routes: [{ distance: 300, duration: 4.5, polyline: [31.23, 121.5, 100, 200] }] },
            },
      ),
    );
    const result = await investigateMap({ center, origin: "甲楼" });
    expect(result.route?.durationSeconds).toBe(270);
    expect(result.route?.path[1][0]).toBeCloseTo(121.5002);
    expect(result.route?.path[1][1]).toBeCloseTo(31.2301);
  });
});

it.runIf(process.env.B1_MAP_LIVE_TEST === "1")(
  "在上海地标调查真实开源地图点位和步行路线",
  async () => {
    const result = await investigateMap({
      address: "上海环球金融中心",
      city: "上海市浦东新区",
      keyword: "咖啡",
      radiusMeters: 800,
      origin: "上海中心大厦",
    });
    console.info(
      JSON.stringify({
        status: result.status,
        source: result.source,
        center: result.center,
        sample: result.places[0]?.name,
        counts: result.counts,
        route: result.route && {
          meters: result.route.distanceMeters,
          seconds: result.route.durationSeconds,
          points: result.route.path.length,
        },
        notes: result.notes,
      }),
    );
    expect(result.center).toBeDefined();
    expect(result.places.length).toBeGreaterThan(0);
    expect(result.route?.distanceMeters).toBeGreaterThan(0);
  },
  45000,
);

it("腾讯矩阵按 OD 限流时缩小批次并保持各起点的回执行序",async()=>{
  const {walkingBatches}=await import("../../../third-party/site-selection/walking-matrix");
  const calls:number[][]=[];
  const wait=vi.fn(async()=>{});
  const result=await walkingBatches([1,2,3,4,5],async chunk=>{
    calls.push(chunk);
    if(chunk.length>2) throw new Error("rate");
    return chunk.map(v=>v*2);
  },e=>e instanceof Error && e.message==="rate",wait);
  expect(calls).toEqual([[1,2,3,4,5],[1,2],[3,4],[5]]);
  expect(wait).toHaveBeenCalledTimes(3);
  expect(result).toEqual([2,4,6,8,10]);
});
