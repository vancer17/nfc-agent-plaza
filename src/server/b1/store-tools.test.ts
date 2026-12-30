// @vitest-environment node
/** 业务 MCP 工具只返回经营语言结果，并严格沿用会话授权范围。 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { diagnosisWindows } from "@/domain/b1/evidence";
import { createShop } from "@/server/shops/store";
import { startStore } from "@/test/b1-store";
import { storeToolHeader } from "@/domain/b1/execution";
import { createSnapshotTables } from "./shop-snapshot";
import { groupScopeKey } from "./group-snapshot";
import { businessRecords, compareTraffic, entranceFlow, storeOverview, trafficSummary } from "./store-tools";
import { POST as mcpPost } from "@/app/api/b1/store-tools/route";

const owner="store-tool-owner";
const asOf="2026-12-08T03:04:00.000Z";
let dir:string,shopId:string,file:string,token:string;

/** 向单店或跨店快照写入指定机位的人数、有效秒数和空场秒数。 */
function insertTraffic(db: DatabaseSync, shop: string | null, start: string, people: number, group: boolean,
  { camera = "camera-1", valid = 300, unknown = 0 }: { camera?: string; valid?: number; unknown?: number } = {}): void {
  const values = [...group && shop ? [shop] : [], start, camera, 7, "main", valid,
    "zone-1", "内区左", people * valid, people ? valid : 0, people ? 0 : valid, unknown, "入口机位"];
  db.prepare("INSERT INTO zone_occupancy_5m VALUES (" + Array<string>(values.length).fill("?").join(",") + ")").run(...values);
}

/** 写入同名入口各自的过线记录，保留独立的机位标识。 */
function insertEntrance(db: DatabaseSync, shop: string | null, start: string, group: boolean,
  camera: string = "door", entries: number = 5): void {
  const values = [...group && shop ? [shop] : [], start, camera, 7, "main", 300, entries, 4, 0, "门口机位"];
  db.prepare("INSERT INTO entrance_flow_5m VALUES (" + Array<string>(values.length).fill("?").join(",") + ")").run(...values);
}

/** 构造北京时间周一已观测到的各项资料，供单店工具按本轮截止读取。 */
function populateSingle(path: string, id: string): void {
  using db = new DatabaseSync(path);
  createSnapshotTables(db, false);
  const windows = diagnosisWindows("week", new Date(asOf));
  db.prepare("INSERT INTO store_profile VALUES (?,?,?,?,?,?)").run(id, "门诊店", "餐饮", "测试路 1 号", "08:00-22:00", asOf);
  for (const name of ["zone_occupancy_5m", "entrance_flow_5m", "entry_activity", "feedback_activity",
    "member_activity", "task_activity", "merchant_measures"]) db.prepare("INSERT INTO coverage VALUES (?,1)").run(name);
  insertTraffic(db,null,windows.current.start,2,false);insertTraffic(db,null,windows.previous.start,1,false);
  insertEntrance(db,null,windows.current.start,false);
  const key=[windows.previous.start,windows.previous.end,windows.current.start,windows.current.end].join("/");
  db.prepare("INSERT INTO merchant_measures VALUES (?,?,?,?,?,?,?,?,?)")
    .run(key,"current",windows.current.start,windows.current.end,"全店","营业额",1000,"元","按记录填报");
  const date = "2026-12-07";
  db.prepare("INSERT INTO entry_activity VALUES (?,?,?,?)").run(date,11,"门口","2");
  db.prepare("INSERT INTO feedback_activity VALUES (?,?,?)").run(date,"低分内部反馈",1);
  db.prepare("INSERT INTO member_activity VALUES (?,?,?,?)").run(date,"门口",3,1);
  db.prepare("INSERT INTO task_activity VALUES (?,?,?,?,?)").run(date,"门口",2,1,date);
}

beforeEach(
  /** 为每例建立真实的独立任务与门店快照。 */
  (): void => {
    dir = mkdtempSync(join(tmpdir(), "store-tools-"));
    vi.stubEnv("SHOP_DATA_DIR", dir);
    shopId = createShop(owner, { name: "测试门店", category: "restaurant" }).merchant.id;
    ({ file, token } = startStore(owner, [shopId], asOf));
    populateSingle(file, shopId);
  },
);
afterEach(()=>{
  vi.unstubAllEnvs();
  rmSync(dir,{recursive:true,force:true});
});

it("单店工具返回经营语言结果，比较只使用两期同时段完整记录",()=>{
  const overview=JSON.parse(storeOverview(token));
  expect(overview).toMatchObject({status:"ready"});
  expect(overview.summary).toContain("门诊店");
  expect(JSON.stringify(overview)).not.toMatch(/zone_occupancy_5m|entrance_flow_5m|merchant_measures/);
  const traffic=JSON.parse(trafficSummary(token,{includeHourly:false}));
  expect(traffic).toMatchObject({status:"partial"});
  expect(traffic.data[0]).toMatchObject({"平均在场人数":2,"有人时段占比":100,"观测分钟":5});
  const compared=JSON.parse(compareTraffic(token,{}));
  expect(compared.data[0]).toMatchObject({"可比较":true,"本期平均在场人数":2,"对比期平均在场人数":1,"变化人数":1});
  const flow=JSON.parse(entranceFlow(token,{}));
  expect(flow.data[0]).toMatchObject({"可靠":true,"进入人次":5,"离开人次":4});
  const records=JSON.parse(businessRecords(token,{}));
  expect(records.data.经营者填报[0]).toMatchObject({指标:"营业额",数值:1000,单位:"元"});
  expect(JSON.stringify(records)).not.toMatch(/zone_occupancy_5m|merchant_measures/);
});

/** 从经营工具的 JSON 回执中取出客流明细，以便按独立机位核对各行。 */
function trafficRows(receipt: string): Record<string, unknown>[] {
  return z.object({ data: z.array(z.record(z.string(), z.unknown())) }).parse(JSON.parse(receipt)).data;
}

it("同名机位和区域的在场人数及分时明细各自统计",
  /** 在同一时段写入第二台机位，核对总览和北京时间小时桶都没有按显示名合并。 */
  (): void => {
    using db = new DatabaseSync(file);
    insertTraffic(db, null, diagnosisWindows("week", new Date(asOf)).current.start, 6, false, { camera: "camera-2" });
    const rows = trafficRows(trafficSummary(token, { includeHourly: true }));
    expect(rows).toHaveLength(2);
    expect(rows[0].区域).not.toBe(rows[1].区域);
    expect(JSON.stringify(rows)).not.toMatch(/camera-[12]|zone-1/);
    for (const people of [2, 6]) {
      const row = rows.find(
        /** 通过已知的独立人数查到对应机位，不依赖返回顺序。 */
        (item: Record<string, unknown>): boolean => item.平均在场人数 === people,
      );
      expect(row).toMatchObject({ 观测分钟: 5, 按小时: [{ 时段: "00:00", 平均在场人数: people }] });
    }
  },
);

it("同名入口按机位独立报告进出人次",
  /** 保留原入口五进四出，增加同名入口九进四出，核对两个过线结果。 */
  (): void => {
    using db = new DatabaseSync(file);
    insertEntrance(db, null, diagnosisWindows("week", new Date(asOf)).current.start, false, "door-2", 9);
    const rows = trafficRows(entranceFlow(token, {}));
    expect(rows).toHaveLength(2);
    expect(rows[0].入口).not.toBe(rows[1].入口);
    expect(rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ 进入人次: 5, 离开人次: 4, 观测分钟: 5 }),
      expect.objectContaining({ 进入人次: 9, 离开人次: 4, 观测分钟: 5 }),
    ]));
  },
);

it("入口有方向不明的记录时只报告已确认人次，全部未确认时不报零",
  /** 在同一入口先加入未确认过线，再移除已确认记录，核对两次查询的可用范围。 */
  (): void => {
    using db = new DatabaseSync(file);
    db.exec("UPDATE entrance_flow_5m SET uncertain=2");
    const mixed: unknown = JSON.parse(entranceFlow(token, {}));
    expect(mixed).toMatchObject({ status: "partial", data: [{ 可靠: false, 进入人次: 5, 离开人次: 4 }] });
    db.exec("UPDATE entrance_flow_5m SET entries=0, exits=0");
    const unconfirmed: unknown = JSON.parse(entranceFlow(token, {}));
    expect(unconfirmed).toMatchObject({ status: "partial", data: [{ 可靠: false }] });
    expect(unconfirmed).not.toHaveProperty("data.0.进入人次");
    expect(unconfirmed).not.toHaveProperty("data.0.离开人次");
  },
);

it.each([
  ["机位编号", "camera_id", "camera-2"],
  ["区域编号", "zone_id", "zone-2"],
  ["修订", "revision", 6],
  ["画质", "quality", "sub"],
])("显示名相同但%s不同，两期无法配对时不返回变化",
  /** 仅改变上周记录的一项身份或口径字段，核对不可比状态和明细。 */
  (_dimension: string, column: string, value: string | number): void => {
    using db = new DatabaseSync(file);
    db.prepare(`UPDATE zone_occupancy_5m SET ${column}=? WHERE start_utc=?`)
      .run(value, diagnosisWindows("week", new Date(asOf)).previous.start);
    const receipt = compareTraffic(token, {});
    expect(JSON.parse(receipt)).toMatchObject({ status: "unavailable" });
    const rows = trafficRows(receipt);
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.可比较).toBe(false);
      expect(row).not.toHaveProperty("变化人数");
      expect(row).not.toHaveProperty("变化率");
    }
  },
);

it("只有上周的记录不足五分钟时也不能计算同期变化",
  /** 本期完整、上期有效时长差一秒，核对双方都必须完整才能参与比较。 */
  (): void => {
    using db = new DatabaseSync(file);
    db.prepare("UPDATE zone_occupancy_5m SET valid_seconds=299,occupied_seconds=299,person_seconds=299,unknown_seconds=1 WHERE start_utc=?")
      .run(diagnosisWindows("week", new Date(asOf)).previous.start);
    const comparison: unknown = JSON.parse(compareTraffic(token, {}));
    expect(comparison).toMatchObject({ status: "unavailable", data: [{ 可比较: false }] });
    expect(comparison).not.toHaveProperty("data.0.变化人数");
  },
);

it("全窗按有效秒数加权，改名后仍只比较双方均完整的五分钟",
  /** 本期共 600 人秒、720 有效秒。仅第一段能与上周完整配对，截止时尚未结束的两段均排除。 */
  (): void => {
    using db = new DatabaseSync(file);
    const { current, previous } = diagnosisWindows("week", new Date(asOf));
    insertTraffic(db, null, "2026-12-06T16:05:00.000Z", 0, false, { valid: 120, unknown: 90 });
    insertTraffic(db, null, "2026-12-06T17:00:00.000Z", 0, false);
    insertTraffic(db, null, "2026-11-29T16:05:00.000Z", 5, false);
    insertTraffic(db, null, "2026-12-08T03:00:00.000Z", 99, false);
    insertTraffic(db, null, "2026-12-01T03:00:00.000Z", 99, false);
    expect(JSON.parse(storeOverview(token))).toMatchObject({ data: {
      统计截止时间: "2026-12-08T11:04:00.000+08:00", 可用数据: [{ 监控记录范围: { 结束: "2026-12-07T01:05:00.000+08:00" } }],
    } });
    db.prepare("UPDATE zone_occupancy_5m SET camera_name='旧称',zone_label='旧区域名' WHERE start_utc<?").run(current.start);
    expect(trafficRows(trafficSummary(token, {}))).toMatchObject([{
      观测分钟: 12, 平均在场人数: 0.83, 有人时段占比: 41.7,
      按小时: [{ 时段: "00:00", 平均在场人数: 1.43 }, { 时段: "01:00", 平均在场人数: 0 }],
    }]);
    expect(trafficRows(compareTraffic(token, {
      currentStart: current.start, currentEnd: current.end, previousStart: previous.start, previousEnd: previous.end,
    }))).toMatchObject([{
      可比较: true, 共同观测分钟: 5, 本期平均在场人数: 2, 对比期平均在场人数: 1, 变化人数: 1,
    }]);
  },
);

it("自定义窗口只计完全落入区间的五分钟，允许同时刻的不同显式时区写法",
  /** 窗口从零点一分到十四分，只有第五至第十分钟完整落在范围内。 */
  (): void => {
    using db = new DatabaseSync(file);
    insertTraffic(db, null, "2026-12-06T16:05:00.000Z", 3, false);
    insertTraffic(db, null, "2026-12-06T16:10:00.000Z", 99, false);
    insertTraffic(db, null, "2026-11-29T16:05:00.000Z", 2, false);
    insertTraffic(db, null, "2026-11-29T16:10:00.000Z", 99, false);
    insertEntrance(db, null, "2026-12-06T16:05:00.000Z", false, "door", 7);
    insertEntrance(db, null, "2026-12-06T16:10:00.000Z", false, "door", 99);
    const start = "2026-12-07T00:01:00+08:00", end = "2026-12-07T00:14:00+08:00";
    expect(trafficRows(trafficSummary(token, { start, end }))).toMatchObject([{ 平均在场人数: 3, 观测分钟: 5 }]);
    expect(trafficRows(entranceFlow(token, { start, end }))).toMatchObject([{ 进入人次: 7, 离开人次: 4 }]);
    expect(trafficRows(compareTraffic(token, {
      currentStart: start, currentEnd: end, previousStart: "2026-11-29T16:01:00Z", previousEnd: "2026-11-29T16:14:00Z",
    }))).toMatchObject([{ 共同观测分钟: 5, 本期平均在场人数: 3, 对比期平均在场人数: 2 }]);
  },
);

it.each([
  ["星期不同", "2026-12-01T00:00:00+08:00", "2026-12-01T01:00:00+08:00"],
  ["时刻不同", "2026-11-30T00:05:00+08:00", "2026-11-30T01:05:00+08:00"],
  ["长度不同", "2026-11-30T00:00:00+08:00", "2026-11-30T01:05:00+08:00"],
  ["两期重叠", "2026-12-07T00:00:00+08:00", "2026-12-07T01:00:00+08:00"],
  ["缺少时区", "2026-11-30T00:00:00", "2026-11-30T01:00:00"],
])("自定义客流对比拒绝%s的窗口",
  /** 固定本周一零点至一点，仅替换对比窗口，要求明确拒绝不满足同期条件的请求。 */
  (_reason: string, previousStart: string, previousEnd: string): void => {
    /** 在当前授权内提交两期时间参数以验证错误类型。 */
    const query = (): string => compareTraffic(token, {
      currentStart: "2026-12-07T00:00:00+08:00", currentEnd: "2026-12-07T01:00:00+08:00",
      previousStart, previousEnd,
    });
    expect(query).toThrow(expect.objectContaining({ status: 422 }));
  },
);

it("MCP 仅向本次尝试列出并执行工具，拒绝空令牌、旧凭证和浏览器请求",
  /** 通过真实传输层检查目录和调用的授权边界。 */
  async (): Promise<void> => {
    /** 构造独立的无状态工具请求。 */
    function call(access: string, method: string = "tools/list", headers: Record<string, string> = {},
      name = "get_store_overview", args: object = {}): Promise<Response> {
      const params = method === "tools/list" ? {} :
        { name, arguments: args, _meta: { callId: crypto.randomUUID() } };
      return mcpPost(new Request("http://localhost/api/b1/store-tools", { method: "POST", headers: {
        "Content-Type": "application/json", Accept: "application/json, text/event-stream", [storeToolHeader]: access, ...headers,
      }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }));
    }
    const listing = await (await call(token)).json();
    expect(listing.result.tools).toEqual(expect.arrayContaining([expect.objectContaining({ name: "get_store_overview" })]));
    const args = { unit: "元/单", calculation: { operation: "divide", numerator: 12000, denominator: 80 } };
    for (let attempt = 0; attempt < 2; attempt++) {
      const computed = await (await call(token, "tools/call", {}, "calculate_metrics", args)).json();
      const receipt: unknown = JSON.parse(computed.result.content[0].text);
      expect(receipt).toMatchObject({ value: 150, unit: "元/单" });
      expect(receipt).not.toHaveProperty("resultId");
      expect(receipt).not.toHaveProperty("sourceRefs");
    }
    const overview = await (await call(token, "tools/call")).json();
    expect(JSON.parse(overview.result.content[0].text)).toMatchObject({ status: "ready" });
    for (const access of ["", "a".repeat(64), "run_" + "a".repeat(64)]) {
      expect((await call(access)).status).toBe(403);
      expect((await call(access, "tools/call")).status).toBe(403);
    }
    expect((await call(token, "tools/list", { cookie: "user=mock" })).status).toBe(403);
    expect((await call(token, "tools/list", { origin: "https://example.org" })).status).toBe(403);
  },
);

it("跨店工具按门店分别返回，门店重名后各项经营结果仍可区分，快照范围不符时拒绝查询",
  /** 使用经营者绑定的跨店库，通过同一会话验证名称只参与显示、时间和权限过滤均按门店执行。 */
  (): void => {
    const merchant = "store-tool-owner-group";
    const first = createShop(merchant, { name: "一号店", category: "restaurant" }).merchant.id;
    const second = createShop(merchant, { name: "二号店", category: "restaurant" }).merchant.id;
    const ids = [first, second].sort(), bindingKey = groupScopeKey(merchant, ids);
    const { token: access, file: dataFile } = startStore(merchant, ids, asOf);
    using db = new DatabaseSync(dataFile);
    createSnapshotTables(db, true);
    const windows = diagnosisWindows("week", new Date(asOf));
    for (const [id, name, people] of [[first, "一号店", 2], [second, "二号店", 4]] as const) {
      db.prepare("INSERT INTO store_profile VALUES (?,?,?,?,?,?,?)")
        .run(bindingKey, id, name, "餐饮", null, "08:00-22:00", asOf);
      db.prepare("INSERT INTO coverage VALUES (?,?,?)").run(id, "zone_occupancy_5m", 1);
      db.prepare("INSERT INTO task_activity VALUES (?,?,?,?,?,?)")
        .run(id, "2026-12-07", "门口", people, people, id === first ? "2026-12-07" : "2026-12-08");
      insertTraffic(db, id, windows.current.start, people, true);
    }
    const rows = trafficRows(trafficSummary(access, { includeHourly: false }));
    expect(rows).toHaveLength(2);
    expect(rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ 门店: "一号店", 区域: "一号店 · 入口机位 · 内区左", 平均在场人数: 2 }),
      expect.objectContaining({ 门店: "二号店", 区域: "二号店 · 入口机位 · 内区左", 平均在场人数: 4 }),
    ]));
    insertEntrance(db, first, windows.current.start, true);
    const later = new Date(Date.parse(windows.current.start) + 300_000).toISOString();
    insertEntrance(db, second, later, true);
    const query = { start: windows.current.start, end: new Date(Date.parse(later) + 300_000).toISOString() };
    const doors = JSON.parse(entranceFlow(access, query));
    expect(doors).toMatchObject({ status: "partial", coverage: { 跨店共同观测分钟: 0 },
      data: [{ 观测分钟: 5 }, { 观测分钟: 5 }], limitations: expect.arrayContaining([expect.stringContaining("不能跨店排名")]) });
    insertEntrance(db, first, later, true);
    expect(JSON.parse(entranceFlow(access, query)).coverage.跨店共同观测分钟).toBe(5);
    db.exec("UPDATE store_profile SET shop_name='分店'");
    const saved = db.prepare("INSERT INTO merchant_measures VALUES (?,?,?,?,?,?,?,?,?,?)");
    saved.run(ids[0], "week", "current", windows.current.start, asOf, "全店", "营业额", 0, "元", "按记录填报");
    saved.run(ids[1], "week", "current", windows.current.start, "2026-12-08T03:04:00.001Z", "全店", "未来专用", 99, "元", "商家估算");
    const names = [{ 门店: "分店" }, { 门店: "分店（同名 2）" }];
    const overview = storeOverview(access);
    expect(overview).not.toContain("未来专用");
    expect(JSON.parse(overview)).toMatchObject({ data: { 门店: names, 可用数据: [
      { ...names[0], 数据项: expect.arrayContaining([{ 名称: "经营者填报数据", 可用: true }]), 填报区间: [{ 指标: "营业额", 本期: "完整落入" }] },
      { ...names[1], 数据项: expect.arrayContaining([{ 名称: "经营者填报数据", 可用: false }]), 填报区间: [] },
    ] } });
    expect(JSON.parse(trafficSummary(access, {}))).toMatchObject({ data: names, coverage: { 门店: names } });
    const tasks = [];
    for (const [i, id] of ids.entries()) {
      tasks.push({ ...names[i], 已开始: id === first ? 2 : 4, 已提交评价: id === first ? 2 : 0 });
    }
    expect(JSON.parse(businessRecords(access, {}))).toMatchObject({
      data: { 评价任务: tasks, 经营者填报: [{ ...names[0], 数值: 0 }] },
      coverage: { 门店: [{ ...names[0], 经营者填报: "有完整落入的填报" }, { ...names[1], 经营者填报: "截止前未见有效填报" }] },
    });
    /** 复用未过期的凭证核对快照自身的绑定和门店集合。 */
    const read = (): string => storeOverview(access);
    db.exec("UPDATE store_profile SET scope_key='another'");
    expect(read).toThrow(expect.objectContaining({ status: 409 }));
    db.prepare("UPDATE store_profile SET scope_key=?").run(bindingKey);
    db.prepare("DELETE FROM store_profile WHERE shop_id=?").run(second);
    expect(read).toThrow(expect.objectContaining({ status: 409 }));
  },
);

it("入口同期只比较完整配对的时段，零基数和方向未知分别处理",
  /** 两期各加入一个同标定入口，另一个区间仅本期有值，不参与变化计算。 */
  (): void => {
    using db = new DatabaseSync(file);
    const { current, previous } = diagnosisWindows("week", new Date(asOf));
    insertEntrance(db, null, previous.start, false, "door", 0);
    insertEntrance(db, null, new Date(Date.parse(current.start) + 300000).toISOString(), false, "door", 100);
    const query = { target: "entrance" } as const;
    expect(JSON.parse(compareTraffic(token, query))).toMatchObject({ status: "partial", data: { 入口对比: [
      { 共同有效分钟: 5, 上期进店人次: 0, 本期进店人次: 5, 进店变化人次: 5, 进店变化率百分数: null, 出店变化率百分数: 0 },
    ] } });
    db.prepare("UPDATE entrance_flow_5m SET uncertain=1 WHERE start_utc=?").run(current.start);
    const unmatched = JSON.parse(compareTraffic(token, query));
    expect(unmatched).toMatchObject({ status: "unavailable", data: { 入口对比: [{ 可比较: false, 共同有效分钟: 0 }] } });
    expect(unmatched.data.入口对比[0]).not.toHaveProperty("进店变化人次");
  },
);
