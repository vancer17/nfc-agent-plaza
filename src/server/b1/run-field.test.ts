// @vitest-environment node
/** B1 业务工具的真实范围和地图来源联测。地图供应商由合成响应代替，其余使用实际门店库和运行授权。 */
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { createShop, getShop, saveShop, withShopDb } from "@/server/shops/store";
import { fieldOwner, fieldShop, fieldUpload, finishField, lastEvidence, startField } from "@/test/run-field";
import { controlRun } from "./chat-execution";
import { digest } from "./chat-store";
import { readB1Evidence } from "./evidence";
import { removeB1Location, saveB1Input } from "./private-inputs";
import { groupPageScope } from "./group-scope";
import { historyDetail } from "./history";
import { stopChatRun } from "./chat-runs";
import { runAnalysis } from "./run-analysis";
import { areaSchema, discoverSchema, locateSchema, type FieldTool } from "./run-field";
import { runTool } from "./run-tools";
import { getWorkspaceAttachments } from "./workspace-store";

vi.mock("@/server/merchant-context",
  /** 模拟登录，单店和跨店归属由门店数据库核实。 */
  (): Promise<typeof import("@/test/merchant-context")> => import("@/test/merchant-context"),
);
let shop: string, close: () => void;
beforeEach(
  /** 商户已有正式门店入口坐标，地图工具应按需复用。 */
  (): void => {
    ({ shop, close } = fieldShop());
    vi.stubEnv("B1_TENCENT_MAP_KEY", "fixture");
    const config = getShop(shop)!;
    saveShop(fieldOwner, shop, { ...config, merchant: { ...config.merchant, address: "示例区门店",
      mapPin: { label: "正式南门", lat: 30.1, lng: 120.1, crs: "gcj02", source: "amap" } } });
  },
);
afterEach(
  /** 释放模拟供应商与全部业务记录。 */
  (): void => close(),
);

/** 发起当前模拟执行进程的工具调用，保持实际的业务去重和授权。 */
function invoke(access: string, tool: FieldTool): Promise<string> {
  return runTool(access, randomUUID(), { ...tool, name: tool.kind }, AbortSignal.timeout(5000));
}

it("百度周边沿用本店入口，按同轮地点引用查路线，记录中不出现密钥",
  /** 核验真实租约下的检索范围、引用传递、同轮复用和步行路网。 */
  async (): Promise<void> => {
    vi.stubEnv("B1_BAIDU_SERVER_AK", "private-baidu-key");
    const config = getShop(shop)!;
    const providerPoiId = "012abcdef123456789012345";
    const entrance = { lat: 30.1, lng: 120.1, crs: "gcj02", label: "南门", source: "baidu", providerPoiId } as const;
    saveShop(fieldOwner, shop, { ...config, merchant: { ...config.merchant, mapPin: entrance, name: "晨光文具" } });
    const ref = { source: "百度地图", id: "adc321aed123456789012345" };
    const nearby = { uid: ref.id, name: "少年宫", point: { x: 120.101, y: 30.101 } };
    const external = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ status: 0, result: { pois: [
        { uid: providerPoiId, name: "晨光·文具", point: { x: 120.1, y: 30.1 } },
        { uid: "abc321aed123456789012349", name: "晨光文具", point: { x: 120.10003, y: 30.1 } },
        nearby, { uid: "def321aed123456789012346", name: "远处公园", point: { x: 120.2, y: 30.2 } },
      ] } }))
      .mockResolvedValueOnce(Response.json({ status: 0, result: { routes: [
        { distance: 325, duration: 260, steps: [{ path: "120.101,30.101;120.1,30.1" }] },
      ] } }));
    vi.stubGlobal("fetch", external);
    const job = startField(shop, { message: "看看周边和到店路线" });
    const overview: FieldTool = { kind: "area", input: { discover: true } };
    const reply = await invoke(job.access, overview);
    expect(JSON.parse(reply)).toMatchObject({ data: {
      matchedStore: { name: "晨光·文具" }, places: [{ name: "晨光文具" }, { references: [ref] }],
    } });
    expect(JSON.parse(reply).data.places[1]).not.toHaveProperty("lng");
    expect(lastEvidence(job)).toMatchObject({ places: [{ name: "晨光文具" }, { lng: 120.101 }] });
    expect(discoverSchema.safeParse({ baiduPoiId: providerPoiId }).success).toBe(false);
    expect(await invoke(job.access, overview)).toBe(reply);
    const walk = await invoke(job.access, { kind: "walk", input: { origins: [ref] } });
    expect(JSON.parse(walk)).toMatchObject({ data: { route: { distanceMeters: 325, durationSeconds: 260 } } });
    expect(external).toHaveBeenCalledTimes(2);
    const search = new URL(String(external.mock.calls[0][0])).searchParams;
    const path = new URL(String(external.mock.calls[1][0])).searchParams;
    expect(search.get("location")).toBe("30.1,120.1");
    expect(search.toString()).not.toContain(providerPoiId);
    expect(path.get("origin")).toBe("30.101,120.101");
    expect(path.get("destination")).toBe(search.get("location"));
    finishField(job);
    const history = historyDetail(fieldOwner, shop, job.sessionId);
    expect(reply + walk + JSON.stringify(history)).not.toContain("private-baidu-key");
  },
);

it("仅按请求调查门店，详情和步行比较必须核对本轮真实供应方及地点编号",
  /** 保留当轮的商业详情供分析，并在持久化回执中只保留可重查的来源。 */
  async (): Promise<void> => {
    const calls: URL[] = [];
    vi.stubGlobal("fetch",
      /** 仅响应门店周边、地点详情和到店步行矩阵，不访问外部网络。 */
      async (url: URL): Promise<Response> => {
        calls.push(url);
        if (url.pathname.endsWith("/search")) return Response.json({ status: 0, data: [
          { id: "station", title: "甲站", address: "一号口", location: { lat: 30.101, lng: 120.101 } },
        ] });
        if (url.pathname.endsWith("/detail")) return Response.json({ status: 0, data: [
          { id: "station", title: "甲站", star_level: 4.5, avg_price: 20, opening_hours: "8:00-18:00" },
        ] });
        if (url.pathname.endsWith("/walking/")) return Response.json({ status: 0, result: { routes: [] } });
        if (url.pathname.endsWith("/matrix")) return Response.json({ status: 0, result: {
          rows: [{ elements: [{ distance: 230, duration: 180 }] }],
        } });
        throw new Error("意外的定位请求。");
      },
    );
    const job = startField(shop, { message: "核查门店附近车站，再核对到店步行距离。" });
    const center = { lat: 0, lng: 0, crs: "gcj02" };
    expect(locateSchema.safeParse({ center }).success).toBe(false);
    expect(discoverSchema.safeParse({ center }).success).toBe(false);
    expect(discoverSchema.safeParse({ osmTags: ["building"] }).success).toBe(false);
    expect(areaSchema.safeParse({ keyword: "车站", discover: true }).success).toBe(false);
    expect(areaSchema.safeParse({ keyword: "车站", center }).success).toBe(false);
    expect(areaSchema.safeParse({ keyword: "车站", origin: "甲站" }).success).toBe(false);
    const ref = { source: "腾讯地图", id: "station" };
    const detail: FieldTool = { kind: "place", input: { refs: [ref] } };
    await expect(invoke(job.access, detail)).rejects.toMatchObject({ status: 422 });
    await expect(invoke(job.access, { kind: "locate", input: { address: "模型猜测的地址" } })).rejects.toMatchObject({ status: 422 });
    await expect(invoke(job.access, { kind: "area", input: { discover: true, address: "模型猜测的地址" } })).rejects.toMatchObject({ status: 422 });
    await expect(invoke(job.access, { kind: "area", input: { keyword: "车站", address: "模型猜测的地址" } })).rejects.toMatchObject({ status: 422 });
    expect(calls).toHaveLength(0);
    const receipt = await invoke(job.access, { kind: "area", input: { keyword: "车站" } });
    const observedAt = z.iso.datetime({ offset: true }).parse(JSON.parse(receipt).data.observedAt);
    expect(observedAt).toMatch(/\+08:00$/);
    expect(lastEvidence(job)).toMatchObject({ observedAt: new Date(observedAt).toISOString() });
    expect(JSON.parse(receipt)).toMatchObject({ status: "ready", coverage: { observedAt }, data: {
      crs: "gcj02", center: { name: "正式南门" }, places: [{ references: [ref] }],
    } });
    expect(receipt).not.toContain("fixture");
    expect(calls[0].searchParams.get("boundary")).toContain("30.100000,120.100000");
    await expect(invoke(job.access, { kind: "place", input: { refs: [{ ...ref, source: "高德地图" }] } })).rejects.toMatchObject({ status: 422 });
    expect(JSON.parse(await invoke(job.access, detail))).toMatchObject({ data: { details: [{ reference: ref, rating: 4.5 }] } });
    expect(JSON.stringify(lastEvidence(job))).not.toMatch(/rating|averagePrice|8:00-18:00/);
    const walked = await invoke(job.access, { kind: "walk", input: { origins: [ref] } });
    expect(JSON.parse(walked)).toMatchObject({ data: { walks: [{ origin: "甲站", distanceMeters: 230, durationSeconds: 180 }] } });
    expect(calls[2].searchParams.get("from")).toBe("30.101000,120.101000");
    expect(calls[2].searchParams.get("to")).toBe("30.100000,120.100000");
    expect(calls[3].pathname).toBe("/ws/distance/v1/matrix");
    finishField(job);
    withShopDb(
      /** 当轮可见的商业字段不能通过持久化工具结果或调用缓存进入历史。 */
      (db: DatabaseSync): void => {
        const transfers = db.prepare(`SELECT count(*) calls,sum(response_bytes>0) completed FROM b1_run_transfers
          WHERE run=? AND operation LIKE 'map:%'`).get(job.runId);
        expect(transfers).toMatchObject({ calls: calls.length, completed: calls.length });
        const stored = db.prepare("SELECT receipt FROM b1_run_results WHERE run=? AND operation='place'").get(job.runId);
        const receipt = String(stored?.receipt);
        expect(JSON.parse(receipt)).toMatchObject({ data: { details: [{ reference: ref, name: "甲站" }] } });
        expect(receipt).not.toMatch(/rating|averagePrice|8:00-18:00/);
        expect(db.prepare("SELECT count(*) n FROM b1_run_tools WHERE run=?").get(job.runId)?.n).toBe(0);
      },
    );
    expect(historyDetail(fieldOwner, shop, job.sessionId).turns[0].fieldEvidence).toHaveLength(3);
    const next = startField(shop, { sessionId: job.sessionId });
    expect(next.prompt).not.toMatch(/上次提问|上次回答|正式南门/);
    await expect(invoke(next.access, detail)).rejects.toMatchObject({ status: 422 });
    expect(calls).toHaveLength(4);
  },
);

it("单一起点核对到店路线，模型读取距离和耗时，历史另保留完整步行折线",
  /** 通过真实工具和历史投影验证单条步行路线不会退化成仅有矩阵数值。 */
  async (): Promise<void> => {
    const external = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ status: 0, result: {
        location: { lat: 30.101, lng: 120.101 }, level: 10, title: "甲站",
      } }))
      .mockResolvedValueOnce(Response.json({ status: 0, result: { routes: [
        { distance: 230, duration: 3, polyline: [30.101, 120.101, -1000, -1000] },
      ] } }));
    vi.stubGlobal("fetch", external);
    const job = startField(shop, { message: "甲站走到我们店要多久？" });
    const text = await invoke(job.access, { kind: "walk", input: { origins: [{ name: "甲站" }] } });
    expect(JSON.parse(text)).toMatchObject({ data: { route: { distanceMeters: 230, durationSeconds: 180 } } });
    expect(text).not.toContain('"path"');
    expect(external).toHaveBeenCalledTimes(2);
    finishField(job);
    expect(historyDetail(fieldOwner, shop, job.sessionId).turns[0].fieldEvidence).toMatchObject([{
      label: "步行路线核对", route: { path: [[120.101, 30.101], [expect.closeTo(120.1), expect.closeTo(30.1)]] },
    }]);
  },
);

/** 通过真实文件校验和成果登记判断当前授权是否允许交付。 */
async function deliverInventory(access: string): Promise<string> {
  const title = "库存核对.txt", payload = JSON.stringify({ outputName: title });
  const reply = await runAnalysis(access, {
    callId: randomUUID(), fileIds: [], digest: digest(payload), bytes: Buffer.byteLength(payload),
    action: { op: "deliver", title },
  }, undefined, Buffer.from("库存 12 件"));
  return z.uuid().parse((await reply.json()).data.artifacts[0].id);
}

it.each(["首次查询", "命中缓存"])("门店没有地址和坐标时，定位%s仍可交付文件和续聊",
  /** 未向地图供应商请求数据，也未取得本地位置，重复查询同一缺口不应中断库存分析。 */
  async (mode: string): Promise<void> => {
    const external = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", external);
    const config = getShop(shop)!;
    saveShop(fieldOwner, shop, { ...config, merchant: { ...config.merchant, address: "", mapPin: null } });
    const job = startField(shop, { message: "库存 12 件，帮我核对。" });
    const locate: FieldTool = { kind: "locate", input: {} };
    const first = await invoke(job.access, locate);
    expect(JSON.parse(first)).toMatchObject({ data: {
      status: "needs_input", locationIssue: { code: "missing_address", address: "" },
    } });
    if (mode === "命中缓存") expect(await invoke(job.access, locate)).toBe(first);
    expect(external).not.toHaveBeenCalled();
    const id = await deliverInventory(job.access);
    finishField(job);
    const ctx = { sessionId: job.sessionId };
    expect(getWorkspaceAttachments(fieldOwner, shop, ctx, [id])[0].bytes.toString()).toBe("库存 12 件");
    const next = startField(shop, ctx);
    expect(next.native?.resume).toMatchObject({ key: job.native?.key });
    finishField(next);
  },
);

it("只核对门店入口不产生周边搜索范围、样本或点位数，已读坐标不能导出或传给下一轮",
  /** 即使检索服务已配置，读取已有入口也仅登记定位依据。 */
  async (): Promise<void> => {
    const external = vi.fn();
    vi.stubGlobal("fetch", external);
    const job = startField(shop, { message: "帮我核对门店入口。" });
    const pin = await invoke(job.access, { kind: "locate", input: {} });
    expect(JSON.parse(pin)).toMatchObject({
      status: "ready", summary: expect.stringContaining("尚未检索周边"), data: { center: { name: "正式南门" } },
    });
    expect(pin).not.toMatch(/keyword|radiusMeters|places|totalPlaces|returnedPlaces|门店周边调查/);
    expect(external).not.toHaveBeenCalled();
    await expect(deliverInventory(job.access)).rejects.toMatchObject({ status: 403 });
    finishField(job);
    expect(historyDetail(fieldOwner, shop, job.sessionId).turns[0].fieldEvidence).toMatchObject([
      { kind: "map", label: "门店位置核对", radiusMeters: 0, center: { name: "正式南门" } },
    ]);
    const next = startField(shop, { sessionId: job.sessionId });
    expect(next.native?.resume).toBeUndefined();
    expect(next.prompt).not.toMatch(/上次提问|上次回答|正式南门/);
    finishField(next);
  },
);

it("周边概览按回执字节预算提供地点，短记录全部送达，长记录截断不影响完整证据",
  /** 对照相同数量、不同长度的点位，验证模型样本和经营者可回查的地点清单。 */
  async (): Promise<void> => {
    const count = 60;
    let address = "西街";
    vi.stubGlobal("fetch",
      /** 供应商返回的类别与检索意图相互独立。 */
      async (): Promise<Response> => Response.json({ status: 0, result: {
        pois: Array.from({ length: count },
          /** 为每个地点生成不同的供应商编号与位置。 */
          (_: unknown, index: number): { id: string; title: string; location: {lat: number; lng: number}; category: string; address: string } => ({
            id: String(index), title: "示例点位" + index, location: { lat: 30.1 + index * 0.0001, lng: 120.1 },
            category: "公共设施", address,
          }),
        ),
      } }),
    );
    const job = startField(shop, { message: "附近有哪些地方？" });
    const all = await invoke(job.access, { kind: "area", input: { discover: true } });
    expect(JSON.parse(all)).toMatchObject({ truncated: false, coverage: { totalPlaces: count, returnedPlaces: count } });
    address = "示例地址".repeat(60);
    const subset = z.object({
      truncated: z.boolean(), coverage: z.object({ totalPlaces: z.number(), returnedPlaces: z.number() }),
      data: z.object({ places: z.array(z.unknown()) }),
    }).parse(JSON.parse(await invoke(job.access, { kind: "area", input: { discover: true, radiusMeters: 900 } })));
    expect(subset.truncated).toBe(true);
    expect(subset.coverage.totalPlaces).toBe(count);
    expect(subset.coverage.returnedPlaces).toBeLessThan(count);
    expect(subset.coverage.returnedPlaces).toBe(subset.data.places.length);
    expect(lastEvidence(job)).toMatchObject({ places: { length: count } });
  },
);

it("关闭外部地图服务后仅能核对已确认的门店位置，不能把缺失的周边数据算作零个地点",
  /** 清空商业密钥并禁用公开回退，确认位置核对和路线查询均未触发网络访问。 */
  async (): Promise<void> => {
    vi.stubEnv("B1_TENCENT_MAP_KEY", "");
    const external = vi.fn();
    vi.stubGlobal("fetch", external);
    const job = startField(shop, { message: "核查附近车站和甲站到店步行路线。" });
    const pin = await invoke(job.access, { kind: "locate", input: {} });
    expect(JSON.parse(pin)).toMatchObject({ status: "ready", data: { center: { name: "正式南门" } } });
    const discovery = await invoke(job.access, { kind: "area", input: { discover: true } });
    expect(JSON.parse(discovery)).toMatchObject({ status: "unavailable", coverage: { totalPlaces: null, returnedPlaces: null } });
    const nearby = await invoke(job.access, { kind: "area", input: { keyword: "车站" } });
    expect(JSON.parse(nearby)).toMatchObject({ status: "unavailable", coverage: { totalPlaces: null },
      limitations: [expect.stringContaining("尚未配置")] });
    const walk = await invoke(job.access, { kind: "walk", input: { origins: [{ name: "甲站" }] } });
    expect(JSON.parse(walk).status).toBe("unavailable");
    expect(external).not.toHaveBeenCalled();
  },
);

/** 从真实门店配置撤回经营者原来确认的入口。 */
function removePin(): void {
  const config = getShop(shop)!;
  config.merchant.mapPin = null;
  saveShop(fieldOwner, shop, config);
}

it.each(["正式入口", "私有位置"])("撤销%s后拒绝缓存命中，并在下次外发或交付前停止本轮",
  /** 分别通过店铺配置和旧版定位仓储撤权，不访问外部地图。 */
  async (source: string): Promise<void> => {
    const external = vi.fn();
    vi.stubGlobal("fetch", external);
    const privatePin = source === "私有位置";
    if (privatePin) {
      removePin();
      saveB1Input(readB1Evidence(getShop(shop)!), {
        kind: "location", label: "旧版东门", latitude: 31, longitude: 119, save: true, revision: 0,
      });
    }
    const job = startField(shop, {}), tool = { kind: "locate", input: {} } as const;
    const first = await invoke(job.access, tool);
    expect(first).toContain(privatePin ? "旧版东门" : "正式南门");
    expect(await invoke(job.access, tool)).toBe(first);
    if (privatePin) removeB1Location(shop, 1);
    else removePin();
    await expect(invoke(job.access, tool)).rejects.toMatchObject({ status: 403 });
    const { runId, attempt, ticket } = job;
    const result = controlRun({ op: "report", runId, attempt, ticket, eventKey: 2, event: privatePin
      ? { kind: "done", text: "这条回答不应交付" }
      : { kind: "sending", sequence: 1, bodyBytes: 120, imageBytes: 0, images: [] } });
    expect(result.state).toBe("closed");
    expect(historyDetail(fieldOwner, shop, job.sessionId).turns[0]).toMatchObject({ answer: "", errorCode: "source_unavailable" });
    expect(external).not.toHaveBeenCalled();
  },
);

it("处理周边查询期间撤回入口，拒绝迟到地点与后续供应商请求",
  /** 首个模拟网络请求撤权后，其他供应商及经营者都不得再收到基于该位置的结果。 */
  async (): Promise<void> => {
    vi.stubEnv("B1_AMAP_WEB_KEY", "fixture");
    const external = vi.fn(
      /** 使用真实门店仓储撤回位置，模拟在途请求回包。 */
      async (): Promise<Response> => {
        removePin();
        return Response.json({ status: "1", pois: [] });
      },
    );
    vi.stubGlobal("fetch", external);
    const job = startField(shop, {});
    await expect(invoke(job.access, { kind: "area", input: { keyword: "车站" } })).rejects.toMatchObject({ status: 403 });
    expect(external).toHaveBeenCalledTimes(1);
    finishField(job);
    const turn = historyDetail(fieldOwner, shop, job.sessionId).turns[0];
    expect(turn.errorCode).toBe("source_unavailable");
    expect(turn.fieldEvidence).toBeUndefined();
  },
);

it("只查询店主指定的其他地标时，撤回门店入口不影响该次查询",
  /** 对照未使用店铺定位的查询，确保权限只影响实际依赖门店坐标的任务。 */
  async (): Promise<void> => {
    vi.stubGlobal("fetch",
      /** 只响应本轮指定地标的查询。 */
      async (): Promise<Response> => Response.json({ status: 0, result: {
        title: "其他地标", location: { lat: 31, lng: 119 }, reliability: 10, level: 9,
      } }),
    );
    const job = startField(shop, { message: "查看其他地标" });
    const tool = { kind: "locate", input: { address: "其他地标" } } as const;
    const first = await invoke(job.access, tool);
    removePin();
    expect(await invoke(job.access, tool)).toBe(first);
    finishField(job);
    expect(historyDetail(fieldOwner, shop, job.sessionId).status).toBe("done");
  },
);

it("仅附件不允许地图查询，所有门店不允许任何现场资料工具",
  /** 授权上限必须约束实际执行，不能只隐藏工具名称。 */
  async (): Promise<void> => {
    const external = vi.fn();
    vi.stubGlobal("fetch", external);
    const { job, id } = await fieldUpload(shop, new File(["评价内容\n真实样本"], "评价.csv"), "selectedFiles");
    const maps: FieldTool[] = [
      { kind: "locate", input: {} },
      { kind: "area", input: { discover: true } },
      { kind: "area", input: { keyword: "车站" } },
      { kind: "place", input: { refs: [{ source: "腾讯地图", id: "a" }] } },
      { kind: "walk", input: { origins: [{ name: "甲站" }] } },
    ];
    for (const tool of maps) await expect(invoke(job.access, tool)).rejects.toMatchObject({ status: 403 });
    finishField(job);
    const branch = createShop(fieldOwner, { name: "另一店", category: "hotel" }).merchant.id;
    const group = groupPageScope(fieldOwner, [{ id: shop }, { id: branch }]);
    const all = startField(shop, {}, group.clientKey);
    const tools: FieldTool[] = [...maps, { kind: "reviews", input: { id } }];
    for (const tool of tools) await expect(invoke(all.access, tool)).rejects.toMatchObject({ status: 403 });
    expect(external).not.toHaveBeenCalled();
  },
);

it.each([204, 304])("地图服务返回 %i 空响应时按零字节结算",
  /** 空响应的请求已实际发送，响应长度已知，不能继续占用整包预留。 */
  async (status: number): Promise<void> => {
    const job = startField(shop, {});
    let sent = 0;
    vi.stubGlobal("fetch",
      /** 累加实际请求地址字节，模拟没有正文的服务响应。 */
      async (url: URL): Promise<Response> => {
        sent += Buffer.byteLength(url.href);
        return new Response(null, { status });
      },
    );
    const failed = await invoke(job.access, { kind: "area", input: { keyword: "车站" } });
    expect(JSON.parse(failed)).toMatchObject({ status: "unavailable", coverage: { totalPlaces: null } });
    expect(sent).toBeGreaterThan(0);
    withShopDb(
      /** 只收取真实传输，计量记录不能留下待确认响应。 */
      (db: DatabaseSync): void => {
        expect(db.prepare("SELECT transfer_bytes FROM b1_run_resources WHERE run=?").get(job.runId)?.transfer_bytes).toBe(sent);
        expect(db.prepare("SELECT response_bytes FROM b1_run_transfers WHERE run=?").get(job.runId)?.response_bytes).toBe(0);
      },
    );
  },
);

it("地图请求期间停止诊断，已抵达的响应不能继续发布",
  /** 停止和结果发布间隔内重新检查实际活动票据。 */
  async (): Promise<void> => {
    const job = startField(shop, {});
    vi.stubGlobal("fetch",
      /** 让停止操作先于地图服务返回。 */
      async (): Promise<Response> => {
        stopChatRun(fieldOwner, shop, job.runId);
        return Response.json({ status: 0, data: [] });
      },
    );
    await expect(invoke(job.access, { kind: "area", input: { keyword: "车站" } })).rejects.toMatchObject({ status: 403 });
    expect(historyDetail(fieldOwner, shop, job.sessionId).turns[0].fieldEvidence).toBeUndefined();
  },
);
